import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { acquireGpuLock, readGpuLockStatus, releaseGpuLock } from "./gpu-lock.mjs";
import { analyzePng, composeContactSheet, diffPngs } from "./image-analysis.mjs";
import {
  HOTSWAP_BOUNDARIES,
  normalizeRepoRelPath,
  planHotSwap
} from "./hotswap-planner.mjs";
import { generatePresetTypeScript } from "./preset-codegen.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const ECP_DIR = path.join(REPO_ROOT, ".local", "ecp");
const STATE_PATH = path.join(ECP_DIR, "state.json");
const CAPTURES_DIR = path.join(ECP_DIR, "captures");
const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CHROME_ARGS = Object.freeze([
  "--force-device-scale-factor=1",
  "--force-high-performance-gpu",
  "--enable-webgpu-developer-features"
]);

function parseArgs(argv) {
  const opts = {
    port: 0,
    vitePort: 0,
    headed: false,
    idleMinutes: 30,
    chrome: process.env.EENGINE_CHROME || DEFAULT_CHROME,
    width: 1280,
    height: 720
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      opts.port = Number(argv[++i] ?? 0);
    } else if (arg === "--vite-port") {
      opts.vitePort = Number(argv[++i] ?? 0);
    } else if (arg === "--headed") {
      opts.headed = true;
    } else if (arg === "--idle-min") {
      opts.idleMinutes = Number(argv[++i] ?? 30);
    } else if (arg === "--chrome") {
      opts.chrome = argv[++i] ?? DEFAULT_CHROME;
    } else if (arg === "--width") {
      opts.width = Number(argv[++i] ?? 1280);
    } else if (arg === "--height") {
      opts.height = Number(argv[++i] ?? 720);
    }
  }
  return opts;
}

function discoverExamples() {
  const examples = [];
  for (const group of ["integrated", "modules"]) {
    const dir = path.join(REPO_ROOT, "examples", group);
    if (!fs.existsSync(dir)) {
      continue;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const html = path.join(dir, entry.name, "index.html");
      if (fs.existsSync(html)) {
        examples.push({
          id: entry.name,
          group,
          route: `/${group}/${entry.name}/`
        });
      }
    }
  }
  examples.sort((a, b) => a.route.localeCompare(b.route));
  return examples;
}

function resolveTargetUrl(target, viteOrigin, query = {}) {
  let rawUrl;
  let exampleId = null;
  if (/^https?:\/\//i.test(target)) {
    rawUrl = target;
  } else {
    const cleaned = String(target || "hello-cube").replace(/^\/+|\/+$/g, "");
    const catalog = discoverExamples();
    const match =
      catalog.find((e) => `${e.group}/${e.id}` === cleaned) ||
      catalog.find((e) => e.id === cleaned);
    if (!match) {
      const available = catalog.map((e) => e.id).join(", ");
      throw new Error(`Unknown example '${target}'. Available: ${available}`);
    }
    exampleId = match.id;
    rawUrl = `${viteOrigin}${match.route}`;
  }
  const parsed = new URL(rawUrl);
  parsed.searchParams.set("ecp", "1");
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) {
      parsed.searchParams.set(k, String(v));
    }
  }
  return { url: parsed.toString(), exampleId };
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

function stampName(prefix, ext = "png") {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const safePrefix = String(prefix || "capture").replace(/[^a-zA-Z0-9_-]+/g, "-");
  return `${safePrefix}-${stamp}.${ext}`;
}

function readJsonBody(req, limitBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Request body exceeds byte limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(new Error(`Invalid JSON body: ${error.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function importFirstExisting(candidates) {
  let lastError;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
    lastError = new Error(`Module not found: ${candidate}`);
  }
  throw lastError;
}

function createEcpLocalAssetsPlugin(mountedFiles) {
  return {
    name: "eengine-ecp-local-assets",
    configureServer(server) {
      server.middlewares.use("/ecp-local", (req, res, next) => {
        const cleanUrl = (req.url || "").split("?")[0];
        const parts = cleanUrl.replace(/^\/+/, "").split("/").filter(Boolean);
        const mountId = parts[0];
        const mountedTarget = mountId ? mountedFiles.get(mountId) : null;
        if (!mountedTarget || !fs.existsSync(mountedTarget)) {
          next();
          return;
        }
        let filePath = mountedTarget;
        const rootStat = fs.statSync(mountedTarget);
        if (rootStat.isDirectory()) {
          const relParts = parts.slice(1).map((seg) => decodeURIComponent(seg));
          const resolvedRoot = path.resolve(mountedTarget);
          const candidate = path.resolve(resolvedRoot, ...relParts);
          const relCheck = path.relative(resolvedRoot, candidate);
          if (relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(candidate)) {
            next();
            return;
          }
          filePath = candidate;
        }
        const stat = fs.statSync(filePath);
        if (stat.isDirectory()) {
          next();
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const mime =
          ext === ".glb"
            ? "model/gltf-binary"
            : ext === ".gltf" || ext === ".json"
              ? "application/json"
              : "application/octet-stream";
        res.setHeader("Content-Type", mime);
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("Accept-Ranges", "bytes");

        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (m) {
            const start = m[1] ? Number(m[1]) : 0;
            const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
            res.statusCode = 206;
            res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
            res.setHeader("Content-Length", end - start + 1);
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
          }
        }
        res.statusCode = 200;
        res.setHeader("Content-Length", stat.size);
        fs.createReadStream(filePath).pipe(res);
      });
    }
  };
}

function median(values) {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (arr.length === 0) {
    return null;
  }
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) * 0.5;
}

function round(v, digits = 4) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return v;
  }
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });

  const gpuLock = await acquireGpuLock({
    repoRoot: REPO_ROOT,
    owner: "ecp-daemon",
    waitMs: 0,
    command: process.argv.join(" ")
  });

  const mountedFiles = new Map();
  let viteServer = null;
  let launchedBrowser = null;
  let httpServer = null;
  let idleTimer = null;
  let shuttingDown = false;

  const cleanup = async (code = 0) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    try {
      if (httpServer) {
        await new Promise((resolve) => httpServer.close(() => resolve()));
      }
    } catch {}
    try {
      if (launchedBrowser) {
        await launchedBrowser.close();
      }
    } catch {}
    try {
      if (viteServer) {
        await viteServer.close();
      }
    } catch {}
    try {
      if (fs.existsSync(STATE_PATH)) {
        const current = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
        if (current?.pid === process.pid) {
          fs.unlinkSync(STATE_PATH);
        }
      }
    } catch {}
    releaseGpuLock(gpuLock);
    process.exit(code);
  };

  process.on("SIGINT", () => void cleanup(0));
  process.on("SIGTERM", () => void cleanup(0));
  process.on("uncaughtException", (error) => {
    console.error("[ECP daemon] uncaughtException:", error);
    void cleanup(1);
  });

  try {
    const { createServer } = await importFirstExisting([
      path.join(REPO_ROOT, "examples", "node_modules", "vite", "dist", "node", "index.js"),
      path.join(REPO_ROOT, "validation", "node_modules", "vite", "dist", "node", "index.js")
    ]);
    const { chromium } = await importFirstExisting([
      path.join(REPO_ROOT, "validation", "node_modules", "playwright-core", "index.mjs")
    ]);
    const { launchChrome } = await import(
      pathToFileURL(path.join(REPO_ROOT, "tools", "gpu-oracle", "browser.mjs")).href
    );

    viteServer = await createServer({
      configFile: path.join(REPO_ROOT, "examples", "vite.config.ts"),
      plugins: [createEcpLocalAssetsPlugin(mountedFiles)],
      clearScreen: false,
      logLevel: "error",
      server: {
        host: "127.0.0.1",
        port: opts.vitePort,
        strictPort: opts.vitePort > 0,
        hmr: false,
        https: undefined,
        fs: {
          allow: [REPO_ROOT]
        }
      }
    });
    await viteServer.listen();
    const viteAddr = viteServer.httpServer.address();
    const vitePort = typeof viteAddr === "object" && viteAddr ? viteAddr.port : opts.vitePort;
    const viteOrigin = `http://127.0.0.1:${vitePort}`;

    launchedBrowser = await launchChrome({
      chromium,
      executablePath: opts.chrome,
      headless: !opts.headed,
      transport: "cdp",
      extraArgs: [...CHROME_ARGS]
    });

    const page = launchedBrowser.page;
    await page.setViewportSize({ width: opts.width, height: opts.height });

    const pageLogs = [];
    const pushLog = (kind, text) => {
      pageLogs.push({ at: new Date().toISOString(), kind, text: String(text).slice(0, 1000) });
      if (pageLogs.length > 200) {
        pageLogs.shift();
      }
    };
    page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        pushLog(`console.${msg.type()}`, msg.text());
      }
    });
    page.on("pageerror", (err) => pushLog("pageerror", err?.stack || err?.message || String(err)));
    page.on("requestfailed", (req) =>
      pushLog("requestfailed", `${req.method()} ${req.url()} (${req.failure()?.errorText || "failed"})`)
    );

    let activeExample = null;
    let activeUrl = null;
    let viewport = { width: opts.width, height: opts.height };
    let queueTail = Promise.resolve();
    let lastHotSwapTimestamp = 0;
    const moduleFingerprints = new Map();
    const watcherDirtyFiles = new Set();

    const getClientModuleGraph = () =>
      viteServer?.environments?.client?.moduleGraph ?? viteServer?.moduleGraph ?? null;

    const statFingerprint = (absPath) => {
      try {
        const st = fs.statSync(absPath);
        return `${Math.trunc(st.mtimeMs)}:${st.size}`;
      } catch {
        return null;
      }
    };

    const snapshotLoadedModules = () => {
      moduleFingerprints.clear();
      watcherDirtyFiles.clear();
      const graph = getClientModuleGraph();
      if (!graph?.fileToModulesMap) {
        return;
      }
      for (const filePath of graph.fileToModulesMap.keys()) {
        const rel = normalizeRepoRelPath(filePath, REPO_ROOT);
        if (!rel || rel.includes("node_modules/")) {
          continue;
        }
        const fp = statFingerprint(filePath);
        if (fp) {
          moduleFingerprints.set(rel.toLowerCase(), { rel, absPath: filePath, fp });
        }
      }
    };

    const detectChangedLoadedFiles = () => {
      const changed = new Map();
      const graph = getClientModuleGraph();
      if (graph?.fileToModulesMap) {
        for (const filePath of graph.fileToModulesMap.keys()) {
          const rel = normalizeRepoRelPath(filePath, REPO_ROOT);
          if (!rel || rel.includes("node_modules/")) {
            continue;
          }
          const key = rel.toLowerCase();
          const fp = statFingerprint(filePath);
          const prev = moduleFingerprints.get(key);
          if (!prev) {
            if (fp) {
              moduleFingerprints.set(key, { rel, absPath: filePath, fp });
            }
          } else if (fp && fp !== prev.fp) {
            changed.set(key, rel);
          }
        }
      }
      for (const rel of watcherDirtyFiles) {
        const key = rel.toLowerCase();
        if (moduleFingerprints.has(key)) {
          changed.set(key, rel);
        }
      }
      return [...changed.values()];
    };

    const buildRelToModulesMap = () => {
      const graph = getClientModuleGraph();
      const byRel = new Map();
      if (!graph?.fileToModulesMap) {
        return byRel;
      }
      for (const [filePath, modSet] of graph.fileToModulesMap.entries()) {
        const rel = normalizeRepoRelPath(filePath, REPO_ROOT);
        if (!rel) {
          continue;
        }
        const key = rel.toLowerCase();
        let list = byRel.get(key);
        if (!list) {
          list = [];
          byRel.set(key, list);
        }
        for (const mod of modSet) {
          list.push(mod);
        }
      }
      return byRel;
    };

    const buildBrowserModuleUrl = (relPath, relToMods, timestamp) => {
      const mods = relToMods.get(relPath.toLowerCase());
      let rawUrl = null;
      if (mods && mods.length > 0) {
        const preferred = mods.find((m) => m.url && !m.url.includes("?")) ?? mods[0];
        rawUrl = preferred?.url ?? null;
      }
      if (!rawUrl) {
        const abs = path.resolve(REPO_ROOT, relPath).replaceAll("\\", "/");
        rawUrl = `/@fs/${abs.startsWith("/") ? abs.slice(1) : abs}`;
      }
      const parsed = new URL(rawUrl, viteOrigin);
      parsed.searchParams.set("t", String(timestamp));
      return parsed.href;
    };

    if (viteServer.watcher) {
      viteServer.watcher.on("change", (changedAbs) => {
        const rel = normalizeRepoRelPath(changedAbs, REPO_ROOT);
        if (rel && !rel.includes("node_modules/")) {
          watcherDirtyFiles.add(rel);
        }
      });
    }

    const runExclusive = (fn) => {
      const next = queueTail.then(fn, fn);
      queueTail = next.catch(() => {});
      return next;
    };

    const callBridge = async (domain, action, args = {}) => {
      return await page.evaluate(
        async ({ domain: d, action: a, args: p }) => {
          const bridge = globalThis.__EENGINE_ECP__;
          if (!bridge || typeof bridge.invoke !== "function") {
            throw new Error(
              "EngineAgentBridge (__EENGINE_ECP__) is not attached on this page. Open a scene first with session.open."
            );
          }
          return await bridge.invoke(d, a, p);
        },
        { domain, action, args }
      );
    };

    const waitForBridgeReady = async (
      minFrames = 3,
      timeoutMs = 90000,
      options = {}
    ) => {
      const waitSurface = options.waitSurface !== false;
      const waitSettled = options.waitSettled === true;
      const startAt = Date.now();
      const deadline = startAt + timeoutMs;
      let bridgeReadyMs = null;
      let surfaceReadyMs = null;
      let settledMs = null;
      let lastStatus = null;
      while (Date.now() < deadline) {
        const status = await page.evaluate(() => {
          const bridge = globalThis.__EENGINE_ECP__;
          if (!bridge) {
            return null;
          }
          try {
            return bridge.invoke("session", "status", {});
          } catch {
            return null;
          }
        });
        if (status) {
          lastStatus = status;
        }
        if (status && status.ready && status.frameCount >= minFrames) {
          if (bridgeReadyMs === null) {
            bridgeReadyMs = Date.now() - startAt;
          }
          const refPhase = status.sceneRefinement?.phase ?? null;
          const isRefining =
            status.bootstrapShading === true ||
            (refPhase !== null && refPhase !== "view-settled" && refPhase !== "limited" && refPhase !== "failed" && refPhase !== "cancelled");
          const surfaceOk =
            !waitSurface ||
            status.hasSurfaceProducts === true ||
            (!isRefining && refPhase === null && status.frameCount >= minFrames + 8);
          if (surfaceOk && surfaceReadyMs === null) {
            surfaceReadyMs = Date.now() - startAt;
          }
          const settledOk =
            !waitSettled ||
            (!status.bootstrapShading &&
              (refPhase === null || refPhase === "view-settled" || refPhase === "limited"));
          if (surfaceOk && settledOk) {
            if (settledMs === null) {
              settledMs = Date.now() - startAt;
            }
            return {
              status,
              timings: {
                bridgeReadyMs,
                surfaceReadyMs,
                ...(waitSettled ? { settledMs } : {})
              }
            };
          }
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const recentErrors = pageLogs.slice(-10);
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for EEngine ECP bridge (minFrames=${minFrames}, waitSurface=${waitSurface}, waitSettled=${waitSettled}). Last status: ${JSON.stringify(lastStatus)}. Recent page logs: ${JSON.stringify(recentErrors)}`
      );
    };

    const captureCanvasPng = async () => {
      const canvas = page.locator("canvas").first();
      if ((await canvas.count()) > 0) {
        const box = await canvas.boundingBox();
        if (box && box.width >= 32 && box.height >= 32) {
          return await canvas.screenshot({ type: "png" });
        }
      }
      return await page.screenshot({ type: "png" });
    };

    const resolveOutPath = (requestedPath, prefix, ext = "png") => {
      const filePath = requestedPath
        ? path.isAbsolute(requestedPath)
          ? requestedPath
          : path.resolve(REPO_ROOT, requestedPath)
        : path.join(CAPTURES_DIR, stampName(prefix, ext));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      return filePath;
    };

    const handleRpc = async (domain, action, args = {}) => {
      // ── Daemon-level Session Orchestration ──
      if (domain === "session" && action === "list_examples") {
        return { examples: discoverExamples() };
      }
      if (domain === "session" && action === "logs") {
        const limit = typeof args.limit === "number" ? Math.max(1, Math.min(200, args.limit)) : 50;
        const result = pageLogs.slice(-limit);
        if (args.clear === true) {
          pageLogs.length = 0;
        }
        return { count: result.length, logs: result };
      }
      if (domain === "session" && action === "open") {
        const target = args.target || args.example || args.url || "hello-cube";
        const width = typeof args.width === "number" ? Math.max(64, Math.floor(args.width)) : viewport.width;
        const height = typeof args.height === "number" ? Math.max(64, Math.floor(args.height)) : viewport.height;
        if (width !== viewport.width || height !== viewport.height) {
          await page.setViewportSize({ width, height });
          viewport = { width, height };
        }
        const { url, exampleId } = resolveTargetUrl(target, viteOrigin, args.query);
        pageLogs.length = 0;
        const timeoutMs = args.timeoutMs ?? 90000;
        const t0 = Date.now();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        const gotoDomMs = Date.now() - t0;
        activeExample = exampleId || target;
        activeUrl = url;
        const ready = await waitForBridgeReady(args.waitFrames ?? 4, timeoutMs, {
          waitSurface: args.waitSurface !== false,
          waitSettled: args.waitSettled === true
        });
        const tUi = Date.now();
        if (args.hideUi !== false && ready.status.uiVisible !== false) {
          await callBridge("visual", "set_ui_visible", { visible: false });
          await callBridge("visual", "wait_settle", { frames: 2 });
        }
        const status = await callBridge("session", "status", {});
        const health = await callBridge("session", "health", {});
        const uiAndHealthMs = Date.now() - tUi;
        snapshotLoadedModules();
        writeStateFile();
        return {
          opened: true,
          target,
          exampleId: activeExample,
          url,
          loadMs: Date.now() - t0,
          timings: {
            gotoDomMs,
            bridgeReadyMs: ready.timings.bridgeReadyMs,
            surfaceReadyMs: ready.timings.surfaceReadyMs,
            ...(ready.timings.settledMs !== undefined ? { settledMs: ready.timings.settledMs } : {}),
            uiAndHealthMs,
            totalMs: Date.now() - t0
          },
          status,
          health,
          recentErrors: pageLogs.filter((l) => l.kind !== "console.warning").slice(-10)
        };
      }
      if (domain === "session" && action === "reload") {
        if (!activeUrl) {
          throw new Error("No scene is currently open. Call session.open first.");
        }
        const preserveState = args.preserveState !== false;
        const timeoutMs = args.timeoutMs ?? 90000;
        const tExport = Date.now();
        let savedPreset = null;
        if (preserveState) {
          try {
            savedPreset = await callBridge("scene", "preset_export", {});
          } catch {
            savedPreset = null;
          }
        }
        const presetExportMs = Date.now() - tExport;
        pageLogs.length = 0;
        const t0 = Date.now();
        await page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
        const pageReloadDomMs = Date.now() - t0;
        const ready = await waitForBridgeReady(args.waitFrames ?? 3, timeoutMs, {
          waitSurface: args.waitSurface !== false,
          waitSettled: args.waitSettled === true
        });
        let applyReport = null;
        let presetApplyMs = 0;
        let settleMs = 0;
        if (savedPreset) {
          const tApply = Date.now();
          applyReport = await callBridge("scene", "preset_apply", { preset: savedPreset });
          presetApplyMs = Date.now() - tApply;
          const tSettle = Date.now();
          await callBridge("visual", "wait_settle", { frames: args.settleFrames ?? 4 });
          settleMs = Date.now() - tSettle;
        }
        const tUi = Date.now();
        if (args.hideUi !== false && ready.status.uiVisible !== false) {
          await callBridge("visual", "set_ui_visible", { visible: false });
          await callBridge("visual", "wait_settle", { frames: 2 });
        }
        const status = await callBridge("session", "status", {});
        const health = await callBridge("session", "health", {});
        const uiAndHealthMs = Date.now() - tUi;
        snapshotLoadedModules();
        return {
          reloaded: true,
          preservedState: Boolean(savedPreset),
          applyReport,
          reloadMs: Date.now() - t0,
          timings: {
            presetExportMs,
            pageReloadDomMs,
            bridgeReadyMs: ready.timings.bridgeReadyMs,
            surfaceReadyMs: ready.timings.surfaceReadyMs,
            ...(ready.timings.settledMs !== undefined ? { settledMs: ready.timings.settledMs } : {}),
            presetApplyMs,
            settleMs,
            uiAndHealthMs,
            totalMs: Date.now() - t0 + presetExportMs
          },
          status,
          health,
          recentErrors: pageLogs.filter((l) => l.kind !== "console.warning").slice(-10)
        };
      }
      if (domain === "session" && action === "toolsets") {
        const bridgeToolsets = activeUrl
          ? await page.evaluate(() => globalThis.__EENGINE_ECP__?.toolsets?.() ?? null)
          : null;
        return {
          daemonActions: [
            "session.list_examples",
            "session.open",
            "session.reload",
            "session.logs",
            "scene.export_code",
            "dev.hot_swap",
            "dev.hot_swap_targets",
            "visual.capture",
            "visual.contact_sheet",
            "visual.diff",
            "visual.sweep_capture",
            "perf.abba",
            "pipeline.cook",
            "diag.run_l1"
          ],
          bridgeToolsets
        };
      }

      // ── Daemon-level Visual Orchestration ──
      if (domain === "visual" && action === "capture") {
        const prevStatus = await callBridge("session", "status", {});
        const prevDebugView = prevStatus.debugView || "none";
        const requestedView = typeof args.debugView === "string" ? args.debugView : null;
        const hideUi = args.hideUi !== false;
        const prevUiVisible = prevStatus.uiVisible !== false;

        try {
          if (requestedView && requestedView !== prevDebugView) {
            await callBridge("visual", "set_debug_view", { view: requestedView });
          }
          if (hideUi && prevUiVisible) {
            await callBridge("visual", "set_ui_visible", { visible: false });
          }
          await callBridge("visual", "wait_settle", {
            frames: args.settleFrames ?? 6,
            waitVsmClean: args.waitVsmClean === true
          });
          const pngBuf = await captureCanvasPng();
          const outPath = resolveOutPath(args.outPath, `${activeExample || "frame"}-${requestedView || prevDebugView}`);
          fs.writeFileSync(outPath, pngBuf);
          const metrics = analyzePng(pngBuf);
          const health = await callBridge("session", "health", {});
          return {
            path: outPath,
            debugView: requestedView || prevDebugView,
            byteLength: pngBuf.length,
            metrics,
            health,
            ...(args.returnBase64 ? { base64: pngBuf.toString("base64") } : {})
          };
        } finally {
          if (requestedView && requestedView !== prevDebugView) {
            try {
              await callBridge("visual", "set_debug_view", { view: prevDebugView });
            } catch {}
          }
          if (hideUi && prevUiVisible && args.keepUiHidden !== true) {
            try {
              await callBridge("visual", "set_ui_visible", { visible: true });
            } catch {}
          }
        }
      }

      if (domain === "visual" && action === "contact_sheet") {
        const views =
          Array.isArray(args.views) && args.views.length > 0
            ? args.views
            : ["none", "base-color", "shading-normal", "roughness"];
        const prevStatus = await callBridge("session", "status", {});
        const prevView = prevStatus.debugView || "none";
        const hideUi = args.hideUi !== false;
        const tiles = [];
        const perViewMetrics = {};

        try {
          if (hideUi) {
            await callBridge("visual", "set_ui_visible", { visible: false });
          }
          for (const view of views) {
            await callBridge("visual", "set_debug_view", { view });
            await callBridge("visual", "wait_settle", { frames: args.settleFrames ?? 4 });
            const png = await captureCanvasPng();
            tiles.push({ label: view === "none" ? "FINAL" : view.toUpperCase(), png });
            perViewMetrics[view] = analyzePng(png);
          }
        } finally {
          try {
            await callBridge("visual", "set_debug_view", { view: prevView });
          } catch {}
        }

        const sheet = composeContactSheet(tiles, {
          columns: args.columns,
          tileWidth: args.tileWidth ?? 640
        });
        const outPath = resolveOutPath(args.outPath, `${activeExample || "sheet"}-contact-sheet`);
        fs.writeFileSync(outPath, sheet.png);
        return {
          path: outPath,
          width: sheet.width,
          height: sheet.height,
          columns: sheet.columns,
          rows: sheet.rows,
          views,
          perViewMetrics,
          ...(args.returnBase64 ? { base64: sheet.png.toString("base64") } : {})
        };
      }

      if (domain === "visual" && action === "diff") {
        if (!args.baselinePath) {
          throw new Error("visual.diff requires 'baselinePath'");
        }
        const basePath = path.isAbsolute(args.baselinePath)
          ? args.baselinePath
          : path.resolve(REPO_ROOT, args.baselinePath);
        const baseBuf = fs.readFileSync(basePath);
        let candPath = args.candidatePath
          ? path.isAbsolute(args.candidatePath)
            ? args.candidatePath
            : path.resolve(REPO_ROOT, args.candidatePath)
          : null;
        let candBuf;
        if (candPath) {
          candBuf = fs.readFileSync(candPath);
        } else {
          const cap = await handleRpc("visual", "capture", {
            settleFrames: args.settleFrames ?? 6,
            hideUi: args.hideUi !== false
          });
          candPath = cap.path;
          candBuf = fs.readFileSync(candPath);
        }
        const diff = diffPngs(baseBuf, candBuf, {
          threshold: args.threshold,
          amplify: args.amplify
        });
        const heatmapPath = resolveOutPath(args.heatmapPath, `${activeExample || "diff"}-heatmap`);
        fs.writeFileSync(heatmapPath, diff.heatmapPng);
        return {
          baselinePath: basePath,
          candidatePath: candPath,
          heatmapPath,
          width: diff.width,
          height: diff.height,
          resized: diff.resized,
          mae: diff.mae,
          rmse: diff.rmse,
          psnrDb: diff.psnrDb,
          ssim: diff.ssim,
          maxChannelDelta: diff.maxChannelDelta,
          changedPxPct: diff.changedPxPct,
          exactMatch: diff.exactMatch,
          ...(args.returnBase64 ? { base64: diff.heatmapPng.toString("base64") } : {})
        };
      }

      if (domain === "visual" && action === "sweep_capture") {
        const steps = Math.max(3, Math.min(60, Math.floor(args.steps ?? 12)));
        const midIndex = Math.floor(steps / 2);
        const sampleIndices = new Set([0, midIndex, steps - 1]);
        const tiles = [];
        const savedFrames = [];

        if (args.hideUi !== false) {
          await callBridge("visual", "set_ui_visible", { visible: false });
        }
        for (let i = 0; i < steps; i++) {
          const t = i / (steps - 1);
          await callBridge("camera", "sweep_step", {
            startPos: args.startPos,
            endPos: args.endPos,
            startTarget: args.startTarget,
            endTarget: args.endTarget,
            t
          });
          await callBridge("visual", "wait_settle", { frames: 1 });
          if (sampleIndices.has(i)) {
            const png = await captureCanvasPng();
            const label = i === 0 ? "T=0.00 START" : i === midIndex ? `T=${t.toFixed(2)} MID` : "T=1.00 END";
            tiles.push({ label, png });
            savedFrames.push({ step: i, t: round(t, 3), metrics: analyzePng(png) });
          }
        }
        const sheet = composeContactSheet(tiles, { columns: 3, tileWidth: 480 });
        const outPath = resolveOutPath(args.outPath, `${activeExample || "sweep"}-contact`);
        fs.writeFileSync(outPath, sheet.png);
        const health = await callBridge("session", "health", {});
        return {
          path: outPath,
          steps,
          samples: savedFrames,
          health,
          ...(args.returnBase64 ? { base64: sheet.png.toString("base64") } : {})
        };
      }

      // ── Daemon-level ABBA Performance Harness ──
      if (domain === "perf" && action === "abba") {
        const frames = args.frames ?? 30;
        const warmup = args.warmup ?? 8;
        const profile = args.profile ?? "daily";
        const labelA = args.labelA ?? "A";
        const labelB = args.labelB ?? "B";

        const applyLeg = async (legPatch, legEffects) => {
          if (legPatch && Object.keys(legPatch).length > 0) {
            await callBridge("scene", "patch_lookdev", { ...legPatch, recordUndo: false });
          }
          if (legEffects && Object.keys(legEffects).length > 0) {
            await callBridge("perf", "set_effects", legEffects);
          }
          await callBridge("visual", "wait_settle", { frames: Math.max(4, warmup) });
        };

        const runLeg = async (legId, legPatch, legEffects) => {
          await applyLeg(legPatch, legEffects);
          const cap = await callBridge("perf", "capture", {
            frames,
            warmup,
            profile,
            includeDocument: true
          });
          return { legId, cap };
        };

        // Snapshot full ScenePresetV2 before ABBA so we restore exact original state in finally.
        let savedPreset = null;
        try {
          savedPreset = await callBridge("scene", "preset_export", {});
        } catch {
          savedPreset = null;
        }

        // Strict serial A1 -> B1 -> B2 -> A2 protocol to detect and cancel thermal drift.
        const legs = [];
        let canonicalCompare = null;
        try {
          legs.push(await runLeg(`${labelA}#1`, args.patchA, args.effectsA));
          legs.push(await runLeg(`${labelB}#1`, args.patchB, args.effectsB));
          legs.push(await runLeg(`${labelB}#2`, args.patchB, args.effectsB));
          legs.push(await runLeg(`${labelA}#2`, args.patchA, args.effectsA));
          if (legs[0]?.cap?.document && legs[1]?.cap?.document) {
            try {
              const rawCmp = await callBridge("perf", "compare", {
                baseline: legs[0].cap.document,
                candidate: legs[1].cap.document
              });
              canonicalCompare = {
                comparable: rawCmp.comparable,
                note: rawCmp.note,
                rowCount: Array.isArray(rawCmp.rows) ? rawCmp.rows.length : 0,
                compatibleRowCount: Array.isArray(rawCmp.rows)
                  ? rawCmp.rows.filter((r) => r.compatible).length
                  : 0,
                differentConditions: Array.isArray(rawCmp.conditions)
                  ? rawCmp.conditions.filter((c) => c.status !== "equal").map((c) => c.name)
                  : []
              };
            } catch (cmpErr) {
              canonicalCompare = { error: cmpErr instanceof Error ? cmpErr.message : String(cmpErr) };
            }
          }
        } finally {
          if (savedPreset) {
            try {
              await callBridge("scene", "preset_apply", { preset: savedPreset, recordUndo: false });
              await callBridge("visual", "wait_settle", { frames: 2 });
            } catch {}
          }
        }

        const a1 = legs[0].cap;
        const b1 = legs[1].cap;
        const b2 = legs[2].cap;
        const a2 = legs[3].cap;

        const aCommandP50 = median([a1.gpuCommandMs?.p50, a2.gpuCommandMs?.p50]);
        const bCommandP50 = median([b1.gpuCommandMs?.p50, b2.gpuCommandMs?.p50]);
        const aDriftPct =
          a1.gpuCommandMs?.p50 && a2.gpuCommandMs?.p50
            ? round((Math.abs(a2.gpuCommandMs.p50 - a1.gpuCommandMs.p50) / a1.gpuCommandMs.p50) * 100, 2)
            : null;
        const bDriftPct =
          b1.gpuCommandMs?.p50 && b2.gpuCommandMs?.p50
            ? round((Math.abs(b2.gpuCommandMs.p50 - b1.gpuCommandMs.p50) / b1.gpuCommandMs.p50) * 100, 2)
            : null;

        const deltaCommandMs =
          aCommandP50 !== null && bCommandP50 !== null ? round(bCommandP50 - aCommandP50, 4) : null;
        const deltaCommandPct =
          deltaCommandMs !== null && aCommandP50 > 0
            ? round((deltaCommandMs / aCommandP50) * 100, 2)
            : null;

        // Per-scope delta summary (B median vs A median).
        const scopeMap = new Map();
        const ingest = (legCap, side) => {
          for (const row of legCap.topScopes || []) {
            const key = `${row.owner}/${row.name}`;
            const item = scopeMap.get(key) ?? { owner: row.owner, name: row.name, a: [], b: [] };
            item[side].push(row.p50Ms);
            scopeMap.set(key, item);
          }
        };
        ingest(a1, "a");
        ingest(a2, "a");
        ingest(b1, "b");
        ingest(b2, "b");
        const scopeDeltas = [...scopeMap.values()]
          .map((item) => {
            const aMs = median(item.a) ?? 0;
            const bMs = median(item.b) ?? 0;
            return {
              owner: item.owner,
              name: item.name,
              aP50Ms: round(aMs, 4),
              bP50Ms: round(bMs, 4),
              deltaMs: round(bMs - aMs, 4)
            };
          })
          .sort((x, y) => Math.abs(y.deltaMs) - Math.abs(x.deltaMs))
          .slice(0, 15);

        const stripDoc = (cap) => {
          const { document: _doc, ...rest } = cap;
          return rest;
        };

        return {
          protocol: "ABBA-serial",
          labels: { A: labelA, B: labelB },
          framesPerLeg: frames,
          warmupPerLeg: warmup,
          summary: {
            aCommandP50Ms: round(aCommandP50, 4),
            bCommandP50Ms: round(bCommandP50, 4),
            deltaCommandMs,
            deltaCommandPct,
            aDriftPct,
            bDriftPct,
            stable: (aDriftPct ?? 0) <= 5 && (bDriftPct ?? 0) <= 5
          },
          scopeDeltas,
          canonicalCompare,
          restoredState: Boolean(savedPreset),
          legs: legs.map((l) => ({ legId: l.legId, ...stripDoc(l.cap) }))
        };
      }

      // ── Daemon-level Offline Asset Cook & Local Cooked Release Mount ──
      if (domain === "pipeline" && action === "cook") {
        if (!args.input) {
          throw new Error("pipeline.cook requires 'input' (.glb file path)");
        }
        const inputPath = path.isAbsolute(args.input)
          ? args.input
          : path.resolve(REPO_ROOT, args.input);
        if (!fs.existsSync(inputPath)) {
          throw new Error(`Input file not found: ${inputPath}`);
        }
        const baseName = path.basename(inputPath, path.extname(inputPath));
        const releaseDir = args.outputDir
          ? path.isAbsolute(args.outputDir)
            ? args.outputDir
            : path.resolve(REPO_ROOT, args.outputDir)
          : path.join(ECP_DIR, "cooked", baseName);
        const cookScratchDir = path.join(releaseDir, ".cook");
        fs.mkdirSync(cookScratchDir, { recursive: true });

        const cookerScript = path.join(REPO_ROOT, "engine", "tools", "cook-offline-scene.mjs");
        const workers =
          typeof args.workers === "number" && Number.isInteger(args.workers) && args.workers >= 1 && args.workers <= 8
            ? args.workers
            : 4;
        const cliArgs = [cookerScript, inputPath, cookScratchDir, String(workers)];
        if (args.vt !== false) {
          cliArgs.push("--vt");
        }
        if (args.fixed !== false) {
          cliArgs.push("--fixed");
        }
        if (typeof args.profile === "string" && args.profile.length > 0) {
          cliArgs.push("--profile", args.profile);
        }

        const t0 = Date.now();
        // On Windows, native tools inside a repo directory can fail with 0xC0000142 / ACL error 5;
        // automatically reuse or stage %LOCALAPPDATA%\EEngine\native-tools when EENGINE_NATIVE_TOOL_DIR is unset.
        const cookEnv = { ...process.env };
        if (!cookEnv.EENGINE_NATIVE_TOOL_DIR) {
          const defaultToolDir = process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, "EEngine", "native-tools")
            : path.join(os.homedir(), ".cache", "eengine", "native-tools");
          const expectedExe = path.join(
            defaultToolDir,
            process.platform === "win32" ? "eengine-asset-cooker.exe" : "eengine-asset-cooker"
          );
          if (!fs.existsSync(expectedExe)) {
            const stageScript = path.join(REPO_ROOT, "engine", "tools", "stage-native-tools.mjs");
            if (fs.existsSync(stageScript)) {
              await new Promise((resolve, reject) => {
                const stager = spawn(process.execPath, [stageScript, defaultToolDir], {
                  cwd: REPO_ROOT,
                  windowsHide: true,
                  stdio: ["ignore", "pipe", "pipe"]
                });
                let err = "";
                stager.stderr.on("data", (d) => (err += d.toString()));
                stager.on("error", reject);
                stager.on("close", (code) =>
                  code === 0 ? resolve() : reject(new Error(`stage-native-tools exited ${code}: ${err}`))
                );
              });
            }
          }
          if (fs.existsSync(expectedExe)) {
            cookEnv.EENGINE_NATIVE_TOOL_DIR = defaultToolDir;
          }
        }
        const cookResult = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, cliArgs, {
            cwd: REPO_ROOT,
            env: cookEnv,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d.toString()));
          child.stderr.on("data", (d) => (stderr += d.toString()));
          child.on("error", reject);
          child.on("close", (code) => {
            if (code === 0) {
              resolve({ code, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) });
            } else {
              reject(new Error(`cook-offline-scene exited with code ${code}: ${stderr || stdout}`));
            }
          });
        });

        // Publish immutable AssetRelease package (release.json + locators/ + shards/ + startup/)
        const { publishScenePackage } = await import(
          pathToFileURL(path.join(REPO_ROOT, "engine", "tools", "extreme-web-asset", "scene-package.mjs")).href
        );
        const published = await publishScenePackage(cookScratchDir, releaseDir, { prune: true });
        const releaseJsonPath = path.join(releaseDir, "release.json");

        let mounted = null;
        if (args.mount === true && activeUrl) {
          if (args.mountMode === "glb") {
            const mountId = crypto.randomBytes(8).toString("hex");
            mountedFiles.set(mountId, inputPath);
            const localUrl = `${viteOrigin}/ecp-local/${mountId}/${encodeURIComponent(path.basename(inputPath))}`;
            mounted = await callBridge("scene", "mount_glb", {
              url: localUrl,
              name: args.name || baseName,
              position: args.position,
              scale: args.scale,
              autoFrame: args.autoFrame
            });
          } else {
            const mountId = crypto.randomBytes(8).toString("hex");
            mountedFiles.set(mountId, releaseDir);
            const releaseUrl = `${viteOrigin}/ecp-local/${mountId}/release.json`;
            mounted = await callBridge("scene", "mount_cooked", {
              url: releaseUrl,
              autoFrame: args.autoFrame !== false,
              replaceScene: args.replaceScene !== false
            });
          }
        }
        return {
          cooked: true,
          input: inputPath,
          outputDir: releaseDir,
          releaseJson: releaseJsonPath,
          published,
          elapsedMs: Date.now() - t0,
          cookLogTail: cookResult.stdout.trim(),
          mounted
        };
      }

      // ── Daemon-level Preset-to-TypeScript Codegen Write-Back ──
      if (domain === "scene" && action === "export_code") {
        const preset =
          args.preset && typeof args.preset === "object"
            ? args.preset
            : await callBridge("scene", "preset_export", {});
        const generated = generatePresetTypeScript(preset, {
          mode: args.mode === "preset" ? "preset" : "standalone",
          engineImportPath: typeof args.engineImportPath === "string" ? args.engineImportPath : undefined,
          devtoolsImportPath: typeof args.devtoolsImportPath === "string" ? args.devtoolsImportPath : undefined,
          functionName: typeof args.functionName === "string" ? args.functionName : undefined
        });
        let writtenPath = null;
        if (typeof args.outPath === "string" && args.outPath.trim().length > 0) {
          writtenPath = path.isAbsolute(args.outPath)
            ? args.outPath
            : path.resolve(REPO_ROOT, args.outPath);
          fs.mkdirSync(path.dirname(writtenPath), { recursive: true });
          fs.writeFileSync(writtenPath, generated.code, "utf8");
        }
        return {
          exported: true,
          mode: generated.mode,
          example: preset.example ?? activeExample ?? "unknown",
          path: writtenPath,
          lineCount: generated.lineCount,
          byteLength: generated.byteLength,
          ...(writtenPath ? {} : { code: generated.code })
        };
      }

      // ── Daemon-level Dev Hot-Swap (Tier 1 WGSL + Tier 2 Pass + Tier 3/4 Auto-Fallback) ──
      if (domain === "dev" && action === "hot_swap_targets") {
        return {
          targets: HOTSWAP_BOUNDARIES
        };
      }
      if (domain === "dev" && action === "hot_swap") {
        if (!activeUrl) {
          throw new Error("No scene is currently open. Call session.open first.");
        }
        const totalStart = Date.now();
        const tDetect = Date.now();
        const explicitFiles = Array.isArray(args.files)
          ? args.files.filter((f) => typeof f === "string" && f.trim().length > 0)
          : [];
        const detectedFiles = explicitFiles.length > 0 ? explicitFiles : detectChangedLoadedFiles();
        const detectMs = Date.now() - tDetect;

        if (args.forceReload === true) {
          const reloadResult = await handleRpc("session", "reload", {
            preserveState: args.preserveState !== false,
            waitFrames: args.waitFrames,
            waitSurface: args.waitSurface,
            waitSettled: args.waitSettled,
            timeoutMs: args.timeoutMs
          });
          return {
            ok: true,
            mode: "full-reload",
            tier: 3,
            changedFiles: detectedFiles,
            fallbackReason: "Explicit full reload requested (--full-reload)",
            leaks: [],
            reloadResult,
            timings: {
              detectMs,
              totalMs: Date.now() - totalStart
            }
          };
        }

        const tPlan = Date.now();
        const relToMods = buildRelToModulesMap();
        const plan = planHotSwap({
          changedFiles: detectedFiles,
          repoRoot: REPO_ROOT,
          getImporters: (relPath) => {
            const mods = relToMods.get(relPath.toLowerCase());
            if (!mods) {
              return [];
            }
            const out = [];
            for (const mod of mods) {
              for (const imp of mod.importers ?? []) {
                if (imp?.file) {
                  out.push(imp.file);
                }
              }
            }
            return out;
          }
        });
        const planMs = Date.now() - tPlan;

        if (plan.mode === "noop") {
          return {
            ok: true,
            mode: "noop",
            tier: 0,
            changedFiles: [],
            targets: [],
            message: "No loaded engine modules changed since last open/reload/hot-swap.",
            timings: {
              detectMs,
              planMs,
              totalMs: Date.now() - totalStart
            }
          };
        }

        if (plan.mode === "full-reload") {
          if (args.fallbackReload === false) {
            return {
              ok: false,
              mode: "fallback-required",
              tier: plan.tier,
              changedFiles: plan.changedFiles,
              targets: plan.targets.map((t) => t.id),
              leaks: plan.leaks,
              fallbackReason: plan.fallbackReason,
              timings: {
                detectMs,
                planMs,
                totalMs: Date.now() - totalStart
              }
            };
          }
          const reloadResult = await handleRpc("session", "reload", {
            preserveState: args.preserveState !== false,
            waitFrames: args.waitFrames,
            waitSurface: args.waitSurface,
            waitSettled: args.waitSettled,
            timeoutMs: args.timeoutMs
          });
          return {
            ok: true,
            mode: "full-reload",
            tier: plan.tier,
            changedFiles: plan.changedFiles,
            leaks: plan.leaks,
            fallbackReason: plan.fallbackReason,
            reloadResult,
            timings: {
              detectMs,
              planMs,
              reloadMs: reloadResult.reloadMs,
              totalMs: Date.now() - totalStart
            }
          };
        }

        // Execute Tier 1 / Tier 2 in-place hot-swap without page reload or scene asset rebuild.
        const tInvalidate = Date.now();
        const timestamp = Math.max(Date.now(), lastHotSwapTimestamp + 1);
        lastHotSwapTimestamp = timestamp;
        const graph = getClientModuleGraph();
        if (graph) {
          const seen = new Set();
          for (const rel of plan.invalidateFiles) {
            const mods = relToMods.get(rel.toLowerCase());
            if (!mods) {
              continue;
            }
            for (const mod of mods) {
              graph.invalidateModule(mod, seen, timestamp, true);
              mod.lastHMRTimestamp = timestamp;
            }
          }
        }
        const bridgeTargets = plan.targets.map((target) => ({
          id: target.id,
          exportName: target.exportName,
          moduleUrl: buildBrowserModuleUrl(target.relPath, relToMods, timestamp)
        }));
        const invalidateMs = Date.now() - tInvalidate;

        const tSwap = Date.now();
        const swapReport = await callBridge("dev", "hot_swap", {
          targets: bridgeTargets,
          settleFrames: args.settleFrames ?? 2
        });
        const swapWallMs = Date.now() - tSwap;

        if (swapReport.ok) {
          // Commit updated file fingerprints only after hot-swap succeeds;
          // rolled-back edits remain dirty so the next fixed edit is detected cleanly.
          for (const rel of plan.changedFiles) {
            const key = rel.toLowerCase();
            const absPath = path.resolve(REPO_ROOT, rel);
            const fp = statFingerprint(absPath);
            if (fp) {
              moduleFingerprints.set(key, { rel, absPath, fp });
            }
            for (const dirty of [...watcherDirtyFiles]) {
              if (dirty.toLowerCase() === key) {
                watcherDirtyFiles.delete(dirty);
              }
            }
          }
        }

        return {
          ok: swapReport.ok,
          rolledBack: swapReport.rolledBack,
          mode: "hot-swap",
          tier: plan.tier,
          changedFiles: plan.changedFiles,
          invalidatedCount: plan.invalidateFiles.length,
          targets: plan.targets.map((t) => ({ id: t.id, tier: t.tier, relPath: t.relPath })),
          results: swapReport.results,
          timings: {
            detectMs,
            planMs,
            invalidateMs,
            importMs: swapReport.timings?.importMs ?? null,
            swapMs: swapReport.timings?.swapMs ?? null,
            settleMs: swapReport.timings?.settleMs ?? null,
            swapWallMs,
            totalMs: Date.now() - totalStart
          },
          status: swapReport.status,
          health: swapReport.health,
          recentErrors: pageLogs.filter((l) => l.kind !== "console.warning").slice(-10)
        };
      }

      // Local file helper for scene.mount_glb when given a local filesystem path.
      if (domain === "scene" && action === "mount_glb" && typeof args.url === "string" && !/^https?:\/\//i.test(args.url)) {
        const localPath = path.isAbsolute(args.url) ? args.url : path.resolve(REPO_ROOT, args.url);
        if (fs.existsSync(localPath)) {
          const mountId = crypto.randomBytes(8).toString("hex");
          mountedFiles.set(mountId, localPath);
          const servedUrl = `${viteOrigin}/ecp-local/${mountId}/${encodeURIComponent(path.basename(localPath))}`;
          return await callBridge("scene", "mount_glb", { ...args, url: servedUrl });
        }
      }

      // Local directory / release.json helper for scene.mount_cooked.
      if (domain === "scene" && action === "mount_cooked" && typeof args.url === "string" && !/^https?:\/\//i.test(args.url)) {
        const localPath = path.isAbsolute(args.url) ? args.url : path.resolve(REPO_ROOT, args.url);
        const releaseDir =
          fs.existsSync(localPath) && fs.statSync(localPath).isDirectory()
            ? localPath
            : path.dirname(localPath);
        const releaseFile = path.join(releaseDir, "release.json");
        if (fs.existsSync(releaseFile)) {
          const mountId = crypto.randomBytes(8).toString("hex");
          mountedFiles.set(mountId, releaseDir);
          const servedUrl = `${viteOrigin}/ecp-local/${mountId}/release.json`;
          return await callBridge("scene", "mount_cooked", { ...args, url: servedUrl });
        }
      }

      // ── Daemon-level Warm-Session L1 Diagnostic Runner (plan V2 §2.9 R0-4 / Q16) ──
      if (domain === "diag" && action === "run_l1") {
        const check = String(args.check ?? "");
        const checkArgs = args.args && typeof args.args === "object" ? args.args : {};
        const tamper = args.tamper && typeof args.tamper === "object" ? args.tamper : null;
        const lockState = readGpuLockStatus(REPO_ROOT);
        if (!lockState.locked || lockState.record?.pid !== process.pid) {
          throw new Error(`ECP daemon does not hold the machine-wide GPU lock (${lockState.lockFile})`);
        }
        const warmMod = await import(pathToFileURL(path.join(REPO_ROOT, "tools", "diagnostics", "lib", "warm-l1.mjs")).href);
        let spec;
        if (check === "velocity") {
          const m = await import(pathToFileURL(path.join(REPO_ROOT, "tools", "diagnostics", "velocity-check.mjs")).href);
          spec = {
            protocol: "eengine-a2-velocity-v1",
            caseId: m.VELOCITY_CASE,
            cArgs: m.canonicalVelocityArgs(checkArgs),
            run: m.runVelocityOnPreparedSession,
            extraFields: (ca, out) => ({ view: ca.view, shiftM: ca.shift, settleFrames: ca.settle, results: out.results })
          };
        } else if (check === "capture") {
          const m = await import(pathToFileURL(path.join(REPO_ROOT, "tools", "diagnostics", "capture-check.mjs")).href);
          spec = {
            protocol: "eengine-a2-capture-v1",
            caseId: m.CAPTURE_CASE,
            cArgs: m.canonicalCaptureArgs(checkArgs),
            run: m.runCaptureOnPreparedSession,
            extraFields: (ca, out) => ({ view: ca.view, settleFrames: ca.settle, results: out.results })
          };
        } else if (check === "terms") {
          const m = await import(pathToFileURL(path.join(REPO_ROOT, "tools", "diagnostics", "terms-check.mjs")).href);
          spec = {
            protocol: "eengine-a2-terms-v1",
            caseId: m.TERMS_CASE,
            cArgs: m.canonicalTermsArgs(checkArgs),
            run: m.runTermsOnPreparedSession,
            extraFields: (ca, out) => ({ viewsRequested: ca.views, settleFrames: ca.settle, views: out.views, missingEvidence: out.missingEvidence })
          };
        } else {
          throw new Error(`Unknown warm L1 check '${check}' (expected velocity | capture | terms)`);
        }

        const casePath = path.join(REPO_ROOT, "validation", "labs", "proving-ground", spec.caseId, "pg.case.json");
        const caseDef = JSON.parse(fs.readFileSync(casePath, "utf8"));
        const consoleErrors = [];
        const onConsole = (msg) => {
          if (msg.type() === "error") {
            consoleErrors.push(msg.text().slice(0, 400));
          }
        };
        const onPageError = (err) => consoleErrors.push(String(err?.message ?? err).slice(0, 400));
        page.on("console", onConsole);
        page.on("pageerror", onPageError);

        const diagSession = {
          origin: viteOrigin,
          page,
          consoleErrors,
          chromeVersion: launchedBrowser.chromeVersion,
          ecp: (d, a, p = {}) => callBridge(d, a, p)
        };

        const t0 = Date.now();
        let prep;
        let outRun;
        let afterManifest = null;
        let cleanupMs = 0;
        try {
          pageLogs.length = 0;
          prep = await warmMod.prepareZeroStateL1Session(diagSession, {
            repoRoot: REPO_ROOT,
            caseDef,
            tearDownFirst: true,
            tamper
          });
          if (Array.isArray(caseDef.viewport) && caseDef.viewport.length === 2) {
            viewport = { width: caseDef.viewport[0], height: caseDef.viewport[1] };
          }
          activeExample = caseDef.adapter;
          activeUrl = page.url();
          outRun = await spec.run(diagSession, spec.cArgs, caseDef, { quiet: true });
          afterManifest = await warmMod.readPageStateManifest(diagSession, {
            repoRoot: REPO_ROOT,
            adapterId: caseDef.adapter
          });
        } finally {
          const tc = Date.now();
          page.off("console", onConsole);
          page.off("pageerror", onPageError);
          if (tamper) {
            await callBridge("visual", "clear_capture_taps", {}).catch(() => {});
            await callBridge("visual", "clear_capture_overrides", {}).catch(() => {});
            await callBridge("visual", "set_lighting_terms", { on: false }).catch(() => {});
            await callBridge("visual", "set_debug_view", { view: "none" }).catch(() => {});
            await callBridge("perf", "set_effects", { renderScale: 1, bloom: false }).catch(() => {});
          }
          snapshotLoadedModules();
          writeStateFile();
          cleanupMs = Date.now() - tc;
        }
        const totalMs = Date.now() - t0;
        const receipt = warmMod.buildL1Receipt({
          repoRoot: REPO_ROOT,
          checkId: check,
          caseId: spec.caseId,
          args: spec.cArgs,
          mode: "warm",
          extra: {
            gpuLockFile: gpuLock.lockFile,
            chromeVersion: launchedBrowser.chromeVersion,
            daemonPid: process.pid
          }
        });
        return {
          protocol: spec.protocol,
          mode: "warm",
          case: spec.caseId,
          ...spec.extraFields(spec.cArgs, outRun),
          wallMs: totalMs,
          timings: {
            startupMs: 0,
            resetMs: prep.timings.resetMs,
            loadMs: prep.timings.loadMs,
            settleMs: outRun.timings.settleMs,
            judgeMs: outRun.timings.judgeMs,
            cleanupMs,
            totalMs
          },
          stateManifest: { before: prep.before, after: afterManifest },
          receipt,
          daemon: {
            pid: process.pid,
            chromeVersion: launchedBrowser.chromeVersion,
            gpuLockFile: gpuLock.lockFile
          },
          status: outRun.status
        };
      }

      // Forward all engine-domain RPCs straight to EngineAgentBridge.
      return await callBridge(domain, action, args);
    };

    const token = crypto.randomBytes(32).toString("hex");
    const resetIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      if (opts.idleMinutes > 0) {
        idleTimer = setTimeout(() => {
          console.error(`[ECP daemon] Idle timeout (${opts.idleMinutes} min) reached; shutting down.`);
          void cleanup(0);
        }, opts.idleMinutes * 60 * 1000);
      }
    };

    let controlUrl = "";
    const writeStateFile = () => {
      fs.mkdirSync(ECP_DIR, { recursive: true });
      const state = {
        pid: process.pid,
        url: controlUrl,
        viteOrigin,
        token,
        chromeVersion: launchedBrowser.chromeVersion,
        headed: opts.headed,
        viewport,
        activeExample,
        activeUrl,
        startedAt: stateStartedAt,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
    };
    const stateStartedAt = new Date().toISOString();

    httpServer = http.createServer(async (req, res) => {
      resetIdleTimer();
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${token}`;
      if (!timingSafeEqualStr(auth, expected)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      const urlPath = (req.url || "/").split("?")[0];
      try {
        if (req.method === "GET" && urlPath === "/ping") {
          sendJson(res, 200, {
            ok: true,
            pid: process.pid,
            viteOrigin,
            chromeVersion: launchedBrowser.chromeVersion,
            headed: opts.headed,
            viewport,
            activeExample,
            activeUrl
          });
          return;
        }
        if (req.method === "POST" && urlPath === "/shutdown") {
          sendJson(res, 200, { ok: true, stopping: true });
          setTimeout(() => void cleanup(0), 20);
          return;
        }
        if (req.method === "POST" && urlPath === "/rpc") {
          const body = await readJsonBody(req);
          const { domain, action, args } = body || {};
          if (!domain || !action) {
            sendJson(res, 400, { ok: false, error: "RPC requires 'domain' and 'action'" });
            return;
          }
          const result = await runExclusive(() => handleRpc(String(domain), String(action), args || {}));
          sendJson(res, 200, { ok: true, result });
          return;
        }
        sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${urlPath}` });
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(opts.port, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    const controlPort = typeof addr === "object" && addr ? addr.port : opts.port;
    controlUrl = `http://127.0.0.1:${controlPort}`;
    writeStateFile();
    resetIdleTimer();

    console.log(
      JSON.stringify({
        event: "ecp-daemon-ready",
        pid: process.pid,
        url: controlUrl,
        viteOrigin,
        chromeVersion: launchedBrowser.chromeVersion,
        headed: opts.headed,
        viewport
      })
    );
  } catch (error) {
    console.error("[ECP daemon] startup failed:", error);
    await cleanup(1);
  }
}

void main();
