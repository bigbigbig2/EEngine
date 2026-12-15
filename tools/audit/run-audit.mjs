#!/usr/bin/env node
/**
 * EEngine Unified Multi-Scene 5-Layer Agent Rendering Audit Orchestrator (ECP v2.1).
 *
 * Strictly serializes every GPU phase on `.local/gpu-lock.json` (4 GB GTX 1650 Ti safe!)
 * across controlled ground-truth benchmarks (`white-furnace`, `gi-lab`) and all 3 hero
 * integrated scenes (`simready-warehouse`, `sponza`, `bistro`).
 *
 * Modes:
 *   --mode cpu                                             (Shader ISA + Architecture + Nsight MCP)
 *   --mode white-furnace                                   (Stage 0 13-sphere + grazing curve)
 *   --mode gi-lab [--views cornell,alcove,specular,pillars,thinwall] [--direct-only] [--ablations]
 *   --mode scene --scene <warehouse|sponza|bistro>         (Multi-viewpoint AOV + Perfetto + FG + VRAM + GPU Timestamps)
 *   --mode cold-start --scene <warehouse|sponza|bistro>    (0s -> 60s cold-start, history resize & GI convergence timeline)
 *   --mode temporal-suite --scene <warehouse|sponza|bistro>(5-trajectory ColorVideoVDP + Motion-Warp suite)
 *   --mode vram-soak --scene <warehouse|sponza|bistro>     (2-minute multi-zone roam + toggle + release leak soak)
 *   --mode calibrate                                       (Batch 0 full toolchain calibration & multi-scene boot self-check)
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadToolchainManifest, loadPlaywright, runAuditPython, runBlenderHeadless } from "./toolchain-paths.mjs";
import { buildMcpServersConfig, verifyNsightMcpReady } from "./gpu-capture-helpers.mjs";
import { captureNsightSession } from "./nsight-bridge.mjs";

const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

export const GI_LAB_AUDIT_VIEWS = {
  cornell: { position: [-0.35, 2.65, 8.1], target: [0.65, 2.2, -1.6], fovDegrees: 48 },
  alcove: { position: [3.2, 2.05, 1.35], target: [9.2, 1.85, -0.35], fovDegrees: 48 },
  // Cleanly inside Zone D (fixes default [-5.1, 2.25, 3.65] which sat inside the 0.36m red wall)
  specular: { position: [-5.65, 2.15, 2.85], target: [-8.6, 0.85, -1.5], fovDegrees: 48 },
  pillars: { position: [-2.8, 2.3, -1.8], target: [-0.5, 2.05, -7.8], fovDegrees: 48 },
  thinwall: { position: [-3.2, 1.55, -7.2], target: [-3.2, 1.45, -10.5], fovDegrees: 48 }
};

export const HERO_SCENES = {
  warehouse: {
    id: "simready-warehouse",
    path: "/integrated/simready-warehouse/index.html?ecp=1",
    settleFrames: 60,
    viewpoints: [
      { id: "interior-hero", position: [-5.07, 4.70, 88.00], target: [-29.07, 1.20, 66.00], fovDegrees: 50, floorProbe: [0.5, 0.82] },
      { id: "forklift-hero", position: [-14.69, 2.77, 92.27], target: [-10.49, 1.47, 96.47], fovDegrees: 35, floorProbe: [0.5, 0.85] },
      { id: "racks-aisle", position: [-30.16, 1.30, 77.48], target: [-30.16, 1.10, 63.48], fovDegrees: 44, floorProbe: [0.5, 0.85] },
      { id: "workbench-closeup", position: [-55.68, 1.88, 96.35], target: [-56.98, 1.03, 95.05], fovDegrees: 32, floorProbe: [0.5, 0.78] },
      { id: "hall-overview", position: [-48.20, 6.20, 46.80], target: [-16.00, 1.40, 78.00], fovDegrees: 52, floorProbe: [0.5, 0.80] }
    ],
    trajectories: {
      static_lock: {
        kind: "static",
        frames: 20,
        startPos: [-5.07, 4.70, 88.00],
        endPos: [-5.07, 4.70, 88.00],
        startTarget: [-29.07, 1.20, 66.00],
        endTarget: [-29.07, 1.20, 66.00],
        fovDegrees: 50
      },
      slow_pan: {
        kind: "motion",
        frames: 18,
        startPos: [-5.07, 4.70, 88.00],
        endPos: [-1.07, 4.70, 84.50],
        startTarget: [-29.07, 1.20, 66.00],
        endTarget: [-26.07, 1.20, 62.00],
        fovDegrees: 50
      },
      corridor_sprint: {
        kind: "motion",
        frames: 18,
        startPos: [-30.16, 1.45, 79.0],
        endPos: [-30.16, 1.45, 67.0],
        startTarget: [-30.16, 1.15, 61.0],
        endTarget: [-30.16, 1.15, 52.0],
        fovDegrees: 44
      },
      whip_180: {
        kind: "whip",
        frames: 20,
        origin: [-24.0, 2.2, 72.0],
        radius: 10.0,
        startYawDeg: 0,
        endYawDeg: 180,
        turnFrames: 8,
        fovDegrees: 50
      }
    }
  },
  sponza: {
    id: "sponza",
    path: "/integrated/sponza/index.html?ecp=1&renderScale=1",
    defaultScalePath: "/integrated/sponza/index.html?ecp=1",
    settleFrames: 48,
    viewpoints: [
      { id: "atrium", position: [-10.25, 4.99, 0.4], target: [-9.25244874, 5.05971715, 0.40556851], fovDegrees: 45, floorProbe: [0.5, 0.85] },
      { id: "arcade", position: [-9.0, 1.5, 3.5], target: [8.0, 1.8, 3.5], fovDegrees: 45, floorProbe: [0.5, 0.85] },
      { id: "upper", position: [-9.0, 5.0, 3.5], target: [5.0, 2.0, 0.0], fovDegrees: 45, floorProbe: [0.5, 0.80] }
    ],
    trajectories: {
      static_lock: {
        kind: "static",
        frames: 20,
        startPos: [-10.25, 4.99, 0.4],
        endPos: [-10.25, 4.99, 0.4],
        startTarget: [-9.25244874, 5.05971715, 0.40556851],
        endTarget: [-9.25244874, 5.05971715, 0.40556851],
        fovDegrees: 45
      },
      slow_pan: {
        kind: "motion",
        frames: 18,
        startPos: [-10.25, 4.5, -0.6],
        endPos: [-10.25, 4.5, 1.4],
        startTarget: [2.0, 3.2, -0.2],
        endTarget: [2.0, 3.2, 0.8],
        fovDegrees: 45
      },
      corridor_sprint: {
        kind: "motion",
        frames: 18,
        startPos: [-9.0, 1.6, 3.6],
        endPos: [3.0, 1.6, 3.6],
        startTarget: [9.0, 1.8, 3.6],
        endTarget: [12.0, 1.8, 3.6],
        fovDegrees: 45
      },
      whip_180: {
        kind: "whip",
        frames: 20,
        origin: [-4.0, 1.8, 3.2],
        radius: 8.0,
        startYawDeg: -10,
        endYawDeg: 170,
        turnFrames: 8,
        fovDegrees: 45
      }
    }
  },
  bistro: {
    id: "bistro-texture-compression",
    path: "/integrated/bistro-texture-compression/index.html?ecp=1&renderScale=1&geometryMiB=512",
    defaultScalePath: "/integrated/bistro-texture-compression/index.html?ecp=1&geometryMiB=512",
    settleFrames: 60,
    viewpoints: [
      { id: "front", useInitialCamera: true, floorProbe: [0.5, 0.82] },
      { id: "vespa-close", position: [-14.8, 1.75, 2.0], target: [-8.2, 1.45, 0.4], fovDegrees: 42, floorProbe: [0.5, 0.82] },
      { id: "puddle-low", position: [-18.2, 0.78, 4.8], target: [-6.5, 2.1, -0.5], fovDegrees: 46, floorProbe: [0.5, 0.82] },
      { id: "alley-depth", position: [-12.5, 2.2, 8.2], target: [4.5, 2.8, 3.2], fovDegrees: 46, floorProbe: [0.5, 0.82] }
    ],
    trajectories: {
      static_lock: {
        kind: "static",
        frames: 20,
        startPos: [-18.2, 0.78, 4.8],
        endPos: [-18.2, 0.78, 4.8],
        startTarget: [-6.5, 2.1, -0.5],
        endTarget: [-6.5, 2.1, -0.5],
        fovDegrees: 46
      },
      slow_pan: {
        kind: "motion",
        frames: 18,
        startPos: [-18.2, 0.9, 4.8],
        endPos: [-16.0, 0.9, 3.2],
        startTarget: [-6.5, 2.0, -0.5],
        endTarget: [-5.5, 2.0, -1.2],
        fovDegrees: 46
      },
      corridor_sprint: {
        kind: "motion",
        frames: 18,
        startPos: [-12.5, 2.2, 8.2],
        endPos: [-4.5, 2.2, 6.2],
        startTarget: [6.0, 2.6, 3.0],
        endTarget: [12.0, 2.6, 2.0],
        fovDegrees: 46
      },
      whip_180: {
        kind: "whip",
        frames: 20,
        origin: [-14.0, 2.0, 4.0],
        radius: 9.0,
        startYawDeg: 20,
        endYawDeg: 200,
        turnFrames: 8,
        fovDegrees: 46
      }
    }
  }
};

function parseArgs(argv) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const opts = {
    mode: "calibrate",
    scene: "warehouse",
    outDir: path.join(REPO_ROOT, ".local", "validation", `audit-${stamp}`),
    views: ["cornell", "alcove", "specular", "pillars", "thinwall"],
    width: 960,
    height: 540,
    cyclesSamples: 96,
    seqFrames: 18,
    durationSec: 60,
    directOnly: false,
    ablations: false,
    skipCycles: false,
    skipNsight: false,
    cyclesCacheDir: null,
    viteUrl: null,
    chrome: process.env.EENGINE_CHROME || DEFAULT_CHROME
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--scene") opts.scene = argv[++i];
    else if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--views") opts.views = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--width") opts.width = Number(argv[++i]);
    else if (a === "--height") opts.height = Number(argv[++i]);
    else if (a === "--samples") opts.cyclesSamples = Number(argv[++i]);
    else if (a === "--seq-frames") opts.seqFrames = Number(argv[++i]);
    else if (a === "--duration-sec") opts.durationSec = Number(argv[++i]);
    else if (a === "--direct-only") opts.directOnly = true;
    else if (a === "--ablations") opts.ablations = true;
    else if (a === "--skip-cycles") opts.skipCycles = true;
    else if (a === "--skip-nsight") opts.skipNsight = true;
    else if (a === "--cycles-cache") opts.cyclesCacheDir = path.resolve(argv[++i]);
    else if (a === "--vite-url") opts.viteUrl = argv[++i];
    else if (a === "--chrome") opts.chrome = argv[++i];
  }
  return opts;
}

async function waitForHttp(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status === 404) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

export async function ensureVite(existingUrl) {
  if (existingUrl) return { url: existingUrl, stop() {} };
  // Never reuse an arbitrary 127.0.0.1:5173 process (it may belong to another checkout or stale cache).
  // Always spawn an isolated fresh Vite instance in examples/ with --force.
  const port = 5283;
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    process.platform === "win32" ? "cmd.exe" : "npx",
    process.platform === "win32"
      ? ["/c", "npx", "vite", "--config", "vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort", "--force"]
      : ["vite", "--config", "vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort", "--force"],
    { cwd: path.join(REPO_ROOT, "examples"), stdio: "ignore" }
  );
  await waitForHttp(url, 30000);
  return {
    url,
    stop() {
      try {
        if (process.platform === "win32" && proc.pid) {
          spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          proc.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    }
  };
}

function runNodeScript(relScript, args = [], timeoutMs = 300_000) {
  const full = path.join(REPO_ROOT, relScript);
  const run = spawnSync(process.execPath, [full, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs
  });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error(`${relScript} exited ${run.status}:\n${(run.stderr || run.stdout || "").slice(-2000)}`);
  }
  return run.stdout;
}

async function launchWebGpuBrowser(chromeExe, width, height) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(chromeExe) ? chromeExe : undefined,
    args: [
      "--force-device-scale-factor=1",
      "--force-high-performance-gpu",
      "--enable-webgpu-developer-features",
      "--enable-unsafe-webgpu"
    ]
  });
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  return { browser, context, page };
}

async function ecp(page, domain, action, args = {}) {
  return page.evaluate(
    async ({ d, a, p }) => {
      const bridge = globalThis.__EENGINE_ECP__;
      if (!bridge) throw new Error("__EENGINE_ECP__ is not attached on this page");
      return bridge.invoke(d, a, p);
    },
    { d: domain, a: action, p: args }
  );
}

async function waitEcpReady(page, timeoutMs = 120_000, minFrames = 4) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await page.evaluate(async () => {
        const b = globalThis.__EENGINE_ECP__;
        if (!b) return null;
        return b.invoke("session", "status", {});
      });
      if (status && status.ready && status.frameCount >= minFrames && status.hasSurfaceProducts) {
        return status;
      }
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for __EENGINE_ECP__ ready after ${timeoutMs}ms`);
}

function writeNpyFromBase64(outPath, base64, shape, dtypeTag) {
  const raw = Buffer.from(base64, "base64");
  const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  const dict = `{'descr': '${dtypeTag}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
  const magic = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]);
  const headerLenUnpadded = magic.length + 2 + dict.length + 1;
  const pad = (64 - (headerLenUnpadded % 64)) % 64;
  const headerText = dict + " ".repeat(pad) + "\n";
  const headerLenBuf = Buffer.alloc(2);
  headerLenBuf.writeUInt16LE(headerText.length, 0);
  fs.writeFileSync(outPath, Buffer.concat([magic, headerLenBuf, Buffer.from(headerText, "ascii"), raw]));
}

async function captureAovPack(page, outDir, channels, maxWidth = 0) {
  fs.mkdirSync(outDir, { recursive: true });
  const merged = { protocol: "ecp-aov-v2", channels: {} };
  for (const ch of channels) {
    const res = await ecp(page, "visual", "capture_aov_float", {
      channel: ch,
      ...(maxWidth > 0 ? { maxWidth } : {})
    });
    if (!merged.frameCount) {
      merged.frameCount = res.frameCount;
      merged.internalResolution = res.internalResolution;
      merged.outputResolution = res.outputResolution;
      merged.preExposure = res.preExposure;
      merged.displayExposure = res.displayExposure;
      merged.camera = res.camera;
    }
    merged.channels[ch] = res.channels[ch];
  }
  const rawJsonPath = path.join(outDir, "eengine_aov_raw.json");
  fs.writeFileSync(rawJsonPath, JSON.stringify(merged), "utf8");
  return rawJsonPath;
}

async function recordTrajectory(page, seqDir, traj, captureMv = true) {
  fs.mkdirSync(seqDir, { recursive: true });
  const frames = traj.frames || 18;
  const fov = traj.fovDegrees || 48;

  if (traj.kind === "whip") {
    const yaw0 = (traj.startYawDeg * Math.PI) / 180;
    const t0 = [
      traj.origin[0] + Math.sin(yaw0) * traj.radius,
      traj.origin[1],
      traj.origin[2] - Math.cos(yaw0) * traj.radius
    ];
    await ecp(page, "camera", "set", { position: traj.origin, target: t0, fovDegrees: fov, cut: true });
    await ecp(page, "visual", "wait_settle", { frames: 12 });
    const turnFrames = Math.max(2, traj.turnFrames || 8);
    for (let i = 0; i < frames; i++) {
      const alpha = Math.min(1, i / (turnFrames - 1));
      const yaw = ((traj.startYawDeg + (traj.endYawDeg - traj.startYawDeg) * alpha) * Math.PI) / 180;
      const tgt = [
        traj.origin[0] + Math.sin(yaw) * traj.radius,
        traj.origin[1],
        traj.origin[2] - Math.cos(yaw) * traj.radius
      ];
      await ecp(page, "camera", "set", { position: traj.origin, target: tgt, fovDegrees: fov, cut: false });
      await ecp(page, "visual", "wait_settle", { frames: 2 });
      const idx = String(i).padStart(3, "0");
      await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
      if (captureMv) {
        await dumpMvFrame(page, seqDir, idx);
      }
    }
    return;
  }

  await ecp(page, "camera", "set", {
    position: traj.startPos,
    target: traj.startTarget,
    fovDegrees: fov,
    cut: true
  });
  await ecp(page, "visual", "wait_settle", { frames: 12 });

  for (let i = 0; i < frames; i++) {
    if (traj.kind !== "static") {
      const t = frames <= 1 ? 0 : i / (frames - 1);
      await ecp(page, "camera", "sweep_step", {
        startPos: traj.startPos,
        endPos: traj.endPos,
        startTarget: traj.startTarget,
        endTarget: traj.endTarget,
        t
      });
    }
    await ecp(page, "visual", "wait_settle", { frames: 2 });
    const idx = String(i).padStart(3, "0");
    await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
    if (captureMv && traj.kind !== "static") {
      await dumpMvFrame(page, seqDir, idx);
    }
  }
}

async function dumpMvFrame(page, seqDir, idx) {
  for (const [ch, prefix, dtype, shapeFn] of [
    ["velocity", "velocity", "<f4", (c) => [c.height, c.width, 4]],
    ["depth_linear", "depth", "<f4", (c) => [c.height, c.width, 4]],
    ["instance_id", "instance", "<u4", (c) => [c.height, c.width]]
  ]) {
    const res = await ecp(page, "visual", "capture_aov_float", { channel: ch, float32: true });
    const c = res.channels[ch];
    if (c?.available && c.dataBase64) {
      writeNpyFromBase64(path.join(seqDir, `${prefix}_${idx}.npy`), c.dataBase64, shapeFn(c), dtype);
    }
  }
}

function resolveHeroScene(key) {
  const k = key === "simready-warehouse" ? "warehouse" : key === "bistro-texture-compression" ? "bistro" : key;
  const spec = HERO_SCENES[k];
  if (!spec) throw new Error(`Unknown hero scene '${key}'. Supported: warehouse, sponza, bistro`);
  return { key: k, spec };
}

// ── Phase 1: CPU Audits ──────────────────────────────────────────────────────

function runCpuAudits(outDir) {
  console.log("[audit] Phase CPU: Shader ISA + Architecture + Nsight MCP config...");
  const isaDir = path.join(outDir, "layer4-shader-isa");
  const archDir = path.join(outDir, "layer5-arch");
  runNodeScript("tools/audit/shader-isa-audit.mjs", ["--out", isaDir]);
  runNodeScript("tools/audit/arch-audit.mjs", ["--out", archDir]);
  const mcpOut = path.join(REPO_ROOT, ".local", "tools", "mcp-servers-config.json");
  fs.writeFileSync(mcpOut, JSON.stringify(buildMcpServersConfig(), null, 2) + "\n", "utf8");
  const nsight = verifyNsightMcpReady();
  return {
    shaderIsaAdvisory: { advisoryOnly: true, ...JSON.parse(fs.readFileSync(path.join(isaDir, "shader-isa-report.json"), "utf8")) },
    shaderIsa: JSON.parse(fs.readFileSync(path.join(isaDir, "shader-isa-report.json"), "utf8")),
    archAudit: JSON.parse(fs.readFileSync(path.join(archDir, "arch-audit-report.json"), "utf8")),
    nsightMcp: nsight,
    mcpConfigPath: mcpOut
  };
}

// ── Phase 2: Stage 0 White Furnace ───────────────────────────────────────────

function runStage0WhiteFurnace(outDir, viteUrl, chromeExe) {
  console.log("[audit] Phase White Furnace: 13-sphere + grazing energy conservation oracle...");
  const wfDir = path.join(outDir, "stage0-white-furnace");
  runNodeScript("tools/audit/white-furnace-audit.mjs", ["--out", wfDir, "--vite-url", viteUrl, "--chrome", chromeExe]);
  return JSON.parse(fs.readFileSync(path.join(wfDir, "white_furnace_report.json"), "utf8"));
}

// ── Phase 3: Controlled gi-lab (Cycles 1:1 Authored + Direct-Only + Ablations) ─

async function runStage2GiLab(outDir, viteUrl, opts) {
  console.log(`[audit] Phase gi-lab (authored 1:1): views=[${opts.views.join(",")}] directOnly=${opts.directOnly} ablations=${opts.ablations}`);
  const stageDir = path.join(outDir, "stage2-gi-lab");
  fs.mkdirSync(stageDir, { recursive: true });
  const cyclesScript = path.join(REPO_ROOT, "tools", "audit", "blender-cycles-aov.py");
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");

  // Step 3A: Render Cycles GPU ground truth with EXACT authored sun (elev=48, azim=25, intensity=1.8, world=0.08) + ContactAO_1m2
  const cyclesPaths = {};
  if (!opts.skipCycles) {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-cycles-gi-lab", waitMs: 120_000 });
    try {
      for (const view of opts.views) {
        const cacheDir = opts.cyclesCacheDir ? path.join(opts.cyclesCacheDir, view, "cycles") : null;
        const vDir = path.join(stageDir, view, "cycles");
        const exrOut = path.join(vDir, "cycles_aov.exr");
        fs.mkdirSync(vDir, { recursive: true });
        if (cacheDir && fs.existsSync(path.join(cacheDir, "cycles_aov.exr"))) {
          cyclesPaths[view] = path.join(cacheDir, "cycles_aov.exr");
          console.log(`[audit]   Reusing cached Cycles EXR: gi-lab/${view}`);
          continue;
        }
        if (fs.existsSync(exrOut) && fs.statSync(exrOut).size > 10000) {
          cyclesPaths[view] = exrOut;
          console.log(`[audit]   Reusing existing Cycles EXR: gi-lab/${view}`);
          continue;
        }
        console.log(`[audit]   Cycles CUDA render: gi-lab/${view} (authored 48/25/1.8 + ContactAO_1m2, ${opts.width}x${opts.height} @ ${opts.cyclesSamples} spp)...`);
        runBlenderHeadless(cyclesScript, [
          "--scene", "gi-lab",
          "--view", view,
          "--lighting", "authored",
          "--sun-elevation", "48",
          "--sun-azimuth", "25",
          "--sun-intensity", "1.8",
          "--world-radiance", "0.08",
          "--contact-ao-distance", "1.2",
          "--width", String(opts.width),
          "--height", String(opts.height),
          "--samples", String(opts.cyclesSamples),
          "--denoise",
          "--out", vDir
        ]);
        cyclesPaths[view] = exrOut;
      }
    } finally {
      lock.release();
    }
  }

  // Step 3B: Capture EEngine ECP v2 AOVs using window.giLab exact hooks!
  const eengineRawPaths = {};
  const directRawPaths = {};
  const ablationRawPaths = {};
  const giLabExtras = {};

  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-eengine-gi-lab", waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
      browser = launched.browser;
      const page = launched.page;
      const consoleErrors = [];
      page.on("pageerror", (e) => consoleErrors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

      const url = `${viteUrl}/modules/gi-lab/index.html?ecp=1&view=${opts.views[0]}&exposure=fixed&fixedExposure=1.0&profile=quality`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await waitEcpReady(page, 90_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false });

      // Use giLab's official automation API so authored sun/dome matches Cycles 1:1!
      const applied = await page.evaluate(() => {
        if (!window.giLab) return { ok: false, reason: "window.giLab missing" };
        window.giLab.setLightPreset("authored");
        window.giLab.setLightingContribution("all");
        return { ok: true, report: window.giLab.report() };
      });
      if (!applied.ok) throw new Error(`gi-lab automation failed: ${applied.reason}`);
      // Wait for GI World SDF + SurfaceCache + async GiScreenProbes pipelines + initial updates before View #1!
      await page.waitForFunction(() => {
        const rep = window.giLab?.report?.();
        const gi = rep?.gi;
        return Boolean(
          gi &&
          (gi.worldReady || gi.worldSdf?.ready) &&
          Number(gi.probesPerUpdate ?? 0) > 0 &&
          Number(gi.screens ?? 0) > 0 &&
          Number(gi.worldUpdates ?? 0) >= 32
        );
      }, { timeout: 90_000 }).catch(() => {});
      await ecp(page, "visual", "wait_settle", { frames: 64 });

      const aovChannels = [
        "linear_hdr",
        "pre_taa_hdr",
        "albedo",
        "normal",
        "roughness_metallic",
        "emissive",
        "local_direct",
        "indirect_diffuse",
        "gi_irradiance",
        "gi_sky_vis",
        "indirect_specular",
        "ao",
        "sun_shadow",
        "depth_linear"
      ];

      const setGiLabView = async (view) => {
        const pose = GI_LAB_AUDIT_VIEWS[view];
        await page.evaluate(({ v, p }) => {
          if (v === "specular" && p) {
            window.giLab.setCamera(p.position, p.target, true);
          } else {
            window.giLab.setView(v);
          }
        }, { v: view, p: pose });
        await ecp(page, "visual", "wait_settle", { frames: 64 });
      };

      for (const view of opts.views) {
        console.log(`[audit]   EEngine ECP v2 AOV capture: gi-lab/${view}...`);
        await setGiLabView(view);
        const vDir = path.join(stageDir, view, "eengine");
        fs.mkdirSync(vDir, { recursive: true });
        await page.screenshot({ path: path.join(vDir, "eengine_srgb.png") });
        eengineRawPaths[view] = await captureAovPack(page, vDir, aovChannels);
        const anomalies = await ecp(page, "visual", "scan_anomalies", { fireflyThreshold: 100 });
        const centerProbe = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 });
        const giRep = await page.evaluate(() => window.giLab.report());
        giLabExtras[view] = { anomalies, centerProbe, giLabReport: giRep };

        if (opts.directOnly) {
          console.log(`[audit]   EEngine direct-only capture: gi-lab/${view}...`);
          await page.evaluate(() => window.giLab.setLightingContribution("direct-only"));
          await setGiLabView(view); // forces temporal history cut + settle!
          const dDir = path.join(stageDir, view, "eengine_direct_only");
          fs.mkdirSync(dDir, { recursive: true });
          await page.screenshot({ path: path.join(dDir, "direct_srgb.png") });
          directRawPaths[view] = await captureAovPack(page, dDir, ["linear_hdr", "pre_taa_hdr", "albedo", "normal", "sun_shadow"]);
          await page.evaluate(() => window.giLab.setLightingContribution("all"));
          await setGiLabView(view);
        }
      }

      if (opts.ablations) {
        // ON vs OFF isolated ablations on cornell (AO, GI) and specular (SSSR)
        await setGiLabView("cornell");
        for (const [tag, patchOff, patchOn] of [
          ["ao_cornell", { ao: false }, { ao: true }],
          ["gi_cornell", { gi: false }, { gi: true }]
        ]) {
          console.log(`[audit]   Ablation capture: ${tag} (OFF vs ON)...`);
          const aDir = path.join(stageDir, "ablations", tag);
          fs.mkdirSync(aDir, { recursive: true });
          await ecp(page, "perf", "set_effects", patchOff);
          await ecp(page, "visual", "wait_settle", { frames: 20 });
          const offRaw = await captureAovPack(page, path.join(aDir, "off"), ["linear_hdr", "ao", "indirect_diffuse"]);
          await ecp(page, "perf", "set_effects", patchOn);
          await ecp(page, "visual", "wait_settle", { frames: 24 });
          const onRaw = await captureAovPack(page, path.join(aDir, "on"), ["linear_hdr", "ao", "indirect_diffuse"]);
          ablationRawPaths[tag] = { offRaw, onRaw, dir: aDir };
        }
        if (opts.views.includes("specular")) {
          await setGiLabView("specular");
          const aDir = path.join(stageDir, "ablations", "sssr_specular");
          fs.mkdirSync(aDir, { recursive: true });
          console.log("[audit]   Ablation capture: sssr_specular (OFF vs ON)...");
          await ecp(page, "perf", "set_effects", { sssr: false });
          await ecp(page, "visual", "wait_settle", { frames: 20 });
          const offRaw = await captureAovPack(page, path.join(aDir, "off"), ["linear_hdr", "indirect_specular"]);
          await ecp(page, "perf", "set_effects", { sssr: true });
          await ecp(page, "visual", "wait_settle", { frames: 24 });
          const onRaw = await captureAovPack(page, path.join(aDir, "on"), ["linear_hdr", "indirect_specular"]);
          ablationRawPaths.sssr_specular = { offRaw, onRaw, dir: aDir };
        }
      }

      giLabExtras.frameGraph = await ecp(page, "arch", "audit_framegraph", {});
      giLabExtras.health = await ecp(page, "session", "health", {});
      giLabExtras.consoleErrors = consoleErrors;
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // Step 3C: Pack EXRs & compute NVIDIA HDR-FLIP + Alignment Gate + Ablations
  const viewReports = {};
  const ablationReports = {};
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-python-gi-lab", waitMs: 120_000 });
    try {
      for (const view of opts.views) {
        const eeDir = path.join(stageDir, view, "eengine");
        const cmpDir = path.join(stageDir, view, "compare");
        runAuditPython(visualScript, ["pack-exr", "--input", eengineRawPaths[view], "--out", eeDir]);
        fs.rmSync(eengineRawPaths[view], { force: true });

        let flipCompare = null;
        if (cyclesPaths[view] && fs.existsSync(cyclesPaths[view])) {
          runAuditPython(visualScript, [
            "compare-aov",
            "--ref", cyclesPaths[view],
            "--test", path.join(eeDir, "eengine_aov.exr"),
            "--out", cmpDir,
            "--tile-size", "256",
            "--top-k", "5",
            "--iqa"
          ]);
          flipCompare = JSON.parse(fs.readFileSync(path.join(cmpDir, "aov_flip_report.json"), "utf8"));
        }

        let directCompare = null;
        if (directRawPaths[view]) {
          const dDir = path.join(stageDir, view, "eengine_direct_only");
          const dCmpDir = path.join(stageDir, view, "compare_direct_only");
          runAuditPython(visualScript, ["pack-exr", "--input", directRawPaths[view], "--out", dDir]);
          fs.rmSync(directRawPaths[view], { force: true });
          if (cyclesPaths[view] && fs.existsSync(cyclesPaths[view])) {
            runAuditPython(visualScript, [
              "compare-aov",
              "--ref", cyclesPaths[view],
              "--test", path.join(dDir, "eengine_aov.exr"),
              "--out", dCmpDir,
              "--direct-only",
              "--tile-size", "256",
              "--top-k", "5"
            ]);
            directCompare = JSON.parse(fs.readFileSync(path.join(dCmpDir, "aov_flip_report.json"), "utf8"));
          }
        }

        viewReports[view] = {
          eengineStats: JSON.parse(fs.readFileSync(path.join(eeDir, "eengine_aov_stats.json"), "utf8")),
          flipCompare,
          directCompare,
          anomalies: giLabExtras[view]?.anomalies ?? null,
          centerProbe: giLabExtras[view]?.centerProbe ?? null
        };
      }

      for (const [tag, pair] of Object.entries(ablationRawPaths)) {
        const offDir = path.join(pair.dir, "off");
        const onDir = path.join(pair.dir, "on");
        runAuditPython(visualScript, ["pack-exr", "--input", pair.offRaw, "--out", offDir]);
        runAuditPython(visualScript, ["pack-exr", "--input", pair.onRaw, "--out", onDir]);
        fs.rmSync(pair.offRaw, { force: true });
        fs.rmSync(pair.onRaw, { force: true });
        runAuditPython(visualScript, [
          "diff-ablation",
          "--on", path.join(onDir, "eengine_aov.exr"),
          "--off", path.join(offDir, "eengine_aov.exr"),
          "--channel", "linear_hdr",
          "--label", tag,
          "--out", pair.dir
        ]);
        ablationReports[tag] = JSON.parse(fs.readFileSync(path.join(pair.dir, `ablation_${tag}.json`), "utf8"));
      }
    } finally {
      lock.release();
    }
  }

  return {
    views: viewReports,
    ablations: ablationReports,
    frameGraph: giLabExtras.frameGraph,
    health: giLabExtras.health,
    consoleErrors: giLabExtras.consoleErrors
  };
}

// ── Phase 4: Generic Hero Scene Deep Audit (warehouse / sponza / bistro) ─────

async function runHeroSceneAudit(outDir, viteUrl, opts, sceneKey) {
  const { key, spec } = resolveHeroScene(sceneKey);
  console.log(`[audit] Phase Hero Scene [${spec.id}]: Multi-viewpoint AOV + Perf + Perfetto + FrameGraph + VRAM...`);
  const scDir = path.join(outDir, `scene-${spec.id}`);
  fs.mkdirSync(scDir, { recursive: true });
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");
  const perfettoScript = path.join(REPO_ROOT, "tools", "audit", "perfetto-trace-audit.py");
  const tracePath = path.join(scDir, `${key}_dawn_trace.json`);

  const aovRawByVp = {};
  const scData = { sceneId: spec.id, urlPath: spec.path, viewpoints: {} };

  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `audit-scene-${key}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
      browser = launched.browser;
      const page = launched.page;
      const consoleErrors = [];
      page.on("pageerror", (e) => consoleErrors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

      const cdp = await launched.context.newCDPSession(page);
      const url = `${viteUrl}${spec.path}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      await ecp(page, "visual", "wait_settle", { frames: spec.settleFrames, waitVsmClean: true, timeoutMs: 30_000 });

      scData.vramBefore = await ecp(page, "arch", "vram_snapshot", {});
      scData.frameGraph = await ecp(page, "arch", "audit_framegraph", {});
      scData.perfWork = await ecp(page, "perf", "capture", { frames: 24, warmup: 8, profile: "work" }).catch(
        () => ecp(page, "perf", "capture", { frames: 24, warmup: 8, profile: "daily" })
      );

      // Record CDP Dawn/V8 trace during viewpoint switching + rendering
      const traceChunks = [];
      let traceResolve;
      const traceComplete = new Promise((res) => { traceResolve = res; });
      cdp.on("Tracing.dataCollected", (ev) => { if (Array.isArray(ev.value)) traceChunks.push(...ev.value); });
      cdp.on("Tracing.tracingComplete", () => traceResolve());
      await cdp.send("Tracing.start", {
        categories: "disabled-by-default-gpu.dawn,gpu,v8,toplevel,latency,devtools.timeline",
        transferMode: "ReportEvents"
      });

      const aovChannels = [
        "linear_hdr",
        "pre_taa_hdr",
        "albedo",
        "normal",
        "roughness_metallic",
        "local_direct",
        "indirect_diffuse",
        "gi_sky_vis",
        "indirect_specular",
        "ao",
        "sun_shadow",
        "depth_linear"
      ];

      for (const vp of spec.viewpoints) {
        console.log(`[audit]   [${spec.id}] Capturing viewpoint: ${vp.id}...`);
        if (!vp.useInitialCamera) {
          await ecp(page, "camera", "set", {
            position: vp.position,
            target: vp.target,
            ...(vp.fovDegrees ? { fovDegrees: vp.fovDegrees } : {}),
            cut: true
          });
        }
        await ecp(page, "visual", "wait_settle", { frames: 28, waitVsmClean: true, timeoutMs: 15_000 });
        const vpDir = path.join(scDir, vp.id);
        fs.mkdirSync(vpDir, { recursive: true });
        await page.screenshot({ path: path.join(vpDir, "srgb.png") });
        aovRawByVp[vp.id] = await captureAovPack(page, vpDir, aovChannels);
        const anomalies = await ecp(page, "visual", "scan_anomalies", { fireflyThreshold: 100 });
        const probeCenter = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 });
        const [fu, fv] = vp.floorProbe || [0.5, 0.82];
        const probeFloor = await ecp(page, "visual", "inspect_pixel_full", { u: fu, v: fv });
        const perfVp = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "daily" });
        scData.viewpoints[vp.id] = { anomalies, probeCenter, probeFloor, perf: perfVp };
      }

      await cdp.send("Tracing.end");
      await Promise.race([traceComplete, new Promise((r) => setTimeout(r, 15_000))]);
      fs.writeFileSync(tracePath, JSON.stringify({ traceEvents: traceChunks }), "utf8");

      scData.vramAfter = await ecp(page, "arch", "vram_snapshot", {});
      scData.health = await ecp(page, "session", "health", {});
      scData.consoleErrors = consoleErrors;
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // Perfetto analysis (CPU)
  const traceReportPath = path.join(scDir, "perfetto_dawn_report.json");
  runAuditPython(perfettoScript, ["--trace", tracePath, "--out", traceReportPath]);
  scData.perfettoTrace = JSON.parse(fs.readFileSync(traceReportPath, "utf8"));
  try {
    if (fs.statSync(tracePath).size > 80 * 1024 * 1024) fs.rmSync(tracePath, { force: true });
  } catch { /* ignore */ }

  // Pack EXRs
  for (const [vpId, rawPath] of Object.entries(aovRawByVp)) {
    const vpDir = path.join(scDir, vpId);
    runAuditPython(visualScript, ["pack-exr", "--input", rawPath, "--out", vpDir]);
    fs.rmSync(rawPath, { force: true });
    scData.viewpoints[vpId].aovStats = JSON.parse(fs.readFileSync(path.join(vpDir, "eengine_aov_stats.json"), "utf8"));
  }

  return scData;
}

// ── Phase 5: Cold-Start 0s -> 60s Timeline & GI Convergence ──────────────────

async function runColdStartTimeline(outDir, viteUrl, opts, sceneKey) {
  const { key, spec } = resolveHeroScene(sceneKey);
  const durationSec = opts.durationSec || 60;
  console.log(`[audit] Phase Cold-Start Timeline [${spec.id}]: sampling 0s -> ${durationSec}s...`);
  const csDir = path.join(outDir, `cold-start-${spec.id}`);
  fs.mkdirSync(csDir, { recursive: true });
  const samples = [];

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `audit-coldstart-${key}`, waitMs: 120_000 });
  let browser = null;
  try {
    const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
    browser = launched.browser;
    const page = launched.page;
    const t0 = Date.now();
    await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await waitEcpReady(page, 90_000, 1);
    await ecp(page, "visual", "set_ui_visible", { visible: false });

    const scheduleSec = [0, 2, 4, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60].filter((s) => s <= durationSec);
    for (const targetSec of scheduleSec) {
      const waitMs = targetSec * 1000 - (Date.now() - t0);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
      const status = await ecp(page, "session", "status", {});
      const fg = await ecp(page, "arch", "audit_framegraph", {});
      const vram = await ecp(page, "arch", "vram_snapshot", {});
      const giStats = await ecp(page, "visual", "capture_aov_float", {
        channel: "indirect_diffuse",
        includeBinary: false
      }).catch(() => null);
      const skyStats = await ecp(page, "visual", "capture_aov_float", {
        channel: "gi_sky_vis",
        includeBinary: false
      }).catch(() => null);
      const probe = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 }).catch(() => null);
      const giOwners = (vram.owners || []).filter((o) => String(o.owner).startsWith("GI/"));
      samples.push({
        targetSec,
        elapsedSec,
        frameCount: status.frameCount,
        resolution: fg.resolution,
        historyResets: (fg.temporalHistory?.entries || []).map((e) => ({
          id: e.id,
          invalidations: e.invalidationCount,
          lastReason: e.lastInvalidationReason
        })),
        liveMiB: vram.liveMiB,
        giTotalMiB: Number(giOwners.reduce((s, o) => s + (o.miB || 0), 0).toFixed(2)),
        giDiffuseMean: giStats?.channels?.indirect_diffuse?.stats?.lumaMean ?? null,
        giSkyVisMean: skyStats?.channels?.gi_sky_vis?.stats?.mean ?? null,
        centerGiValid: probe?.gi?.valid ?? null,
        centerIndirectDiffuse: probe?.gi?.indirectDiffuse ?? null
      });
      if ([0, 10, 30, 60].includes(targetSec)) {
        await page.screenshot({ path: path.join(csDir, `coldstart_t${String(targetSec).padStart(2, "0")}s.png`) });
      }
      console.log(
        `[audit]   t=${elapsedSec}s frame=${status.frameCount} live=${vram.liveMiB}MiB giDiff=${samples.at(-1).giDiffuseMean} giValid=${samples.at(-1).centerGiValid}`
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    lock.release();
  }

  const outPath = path.join(csDir, "cold_start_timeline.json");
  fs.writeFileSync(outPath, JSON.stringify({ sceneId: spec.id, durationSec, samples }, null, 2) + "\n", "utf8");
  return { sceneId: spec.id, outPath, samples };
}

// ── Phase 6: 5-Trajectory Temporal Suite (ColorVideoVDP + Motion-Warp) ───────

async function runTemporalSuite(outDir, viteUrl, opts, sceneKey) {
  const { key, spec } = resolveHeroScene(sceneKey);
  console.log(`[audit] Phase Temporal Suite [${spec.id}]: static_lock / slow_pan / corridor_sprint / whip_180...`);
  const tmpDir = path.join(outDir, `temporal-${spec.id}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");
  const trajKeys = Object.keys(spec.trajectories);

  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `audit-temporal-cap-${key}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
      browser = launched.browser;
      const page = launched.page;
      await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      // Ensure scene bootstrap shading & initial VT/GI streaming settle before steady-state temporal capture.
      {
        const settleDeadline = Date.now() + 45_000;
        while (Date.now() < settleDeadline) {
          const st = await ecp(page, "session", "status", {}).catch(() => null);
          if (st?.refinementPhase === "view-settled") break;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      await ecp(page, "visual", "wait_settle", { frames: spec.settleFrames, waitVsmClean: true, timeoutMs: 25_000 });

      for (const tKey of trajKeys) {
        console.log(`[audit]   [${spec.id}] Recording trajectory: ${tKey}...`);
        await recordTrajectory(page, path.join(tmpDir, tKey, "seq"), spec.trajectories[tKey], true);
      }
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  const results = {};
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `audit-temporal-eval-${key}`, waitMs: 120_000 });
    try {
      for (const tKey of trajKeys) {
        const traj = spec.trajectories[tKey];
        const seqDir = path.join(tmpDir, tKey, "seq");
        const repDir = path.join(tmpDir, tKey, "report");
        console.log(`[audit]   [${spec.id}] ColorVideoVDP (CUDA) + Motion-Warp: ${tKey}...`);
        runAuditPython(visualScript, [
          "temporal-audit",
          "--seq-dir", seqDir,
          "--out", repDir,
          "--fps", "60",
          "--max-cvvdp-frames", "16",
          ...(traj.kind === "static" ? ["--static"] : []),
          "--iqa"
        ]);
        results[tKey] = JSON.parse(fs.readFileSync(path.join(repDir, "temporal_audit_report.json"), "utf8"));
      }
    } finally {
      lock.release();
    }
  }

  return { sceneId: spec.id, trajectories: results };
}

// ── Phase 7: 2-Minute Multi-Zone VRAM Soak ───────────────────────────────────

async function runVramSoak(outDir, viteUrl, opts, sceneKey) {
  const { key, spec } = resolveHeroScene(sceneKey);
  const durationSec = opts.durationSec || 120;
  console.log(`[audit] Phase VRAM Soak [${spec.id}]: ${durationSec}s multi-zone roam + debug-view toggles...`);
  const soakDir = path.join(outDir, `vram-soak-${spec.id}`);
  fs.mkdirSync(soakDir, { recursive: true });
  const timeline = [];

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `audit-soak-${key}`, waitMs: 120_000 });
  let browser = null;
  try {
    const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
    browser = launched.browser;
    const page = launched.page;
    await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await waitEcpReady(page, 120_000);
    await ecp(page, "visual", "set_ui_visible", { visible: false });
    await ecp(page, "visual", "wait_settle", { frames: spec.settleFrames });

    const start = Date.now();
    let step = 0;
    const debugViews = ["none", "base-color", "shading-normal", "vt-fallback", "none"];
    while ((Date.now() - start) / 1000 < durationSec) {
      const vp = spec.viewpoints[step % spec.viewpoints.length];
      if (!vp.useInitialCamera) {
        await ecp(page, "camera", "set", { position: vp.position, target: vp.target, cut: true });
      }
      if (step % 3 === 2) {
        const dv = debugViews[Math.floor(step / 3) % debugViews.length];
        await ecp(page, "visual", "set_debug_view", { view: dv }).catch(() => {});
      }
      await ecp(page, "visual", "wait_settle", { frames: 20 });
      const snap = await ecp(page, "arch", "vram_snapshot", {});
      timeline.push({
        step,
        elapsedSec: Number(((Date.now() - start) / 1000).toFixed(1)),
        viewpoint: vp.id,
        liveMiB: snap.liveMiB,
        peakMiB: snap.peakMiB,
        topOwners: (snap.owners || []).slice(0, 8)
      });
      step++;
      await new Promise((r) => setTimeout(r, 4000));
    }
    await ecp(page, "visual", "set_debug_view", { view: "none" }).catch(() => {});
  } finally {
    if (browser) await browser.close().catch(() => {});
    lock.release();
  }

  const first = timeline[0]?.liveMiB ?? 0;
  const last = timeline.at(-1)?.liveMiB ?? 0;
  const mins = Math.max(0.25, (timeline.at(-1)?.elapsedSec ?? durationSec) / 60);
  const driftMiBPerMin = Number(((last - first) / mins).toFixed(3));
  const summary = { sceneId: spec.id, durationSec, startMiB: first, endMiB: last, driftMiBPerMin, timeline };
  const outPath = path.join(soakDir, "vram_soak_report.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  return summary;
}

// ── Phase 0: Batch 0 Full Calibration Self-Check ─────────────────────────────

async function runBatch0Calibration(outDir, viteUrl, opts) {
  console.log("[audit] === Batch 0 Full Calibration Self-Check ===");
  const report = {
    schema: "eengine-batch0-calibration-v1",
    generatedAt: new Date().toISOString(),
    checks: {}
  };

  // 1. CPU Shader ISA (verify expanded L1/L3/L5 shaders & 0 NAGA_ERROR)
  report.checks.cpu = runCpuAudits(outDir);

  // 2. gi-lab authored 1:1 calibration on cornell + specular (verify Normal < 1.5 deg, Albedo < 0.04, ContactAO_1m2 present)
  const calGiOpts = { ...opts, views: ["cornell", "specular"], cyclesSamples: 64, directOnly: true, ablations: false };
  report.checks.giLabCalibration = await runStage2GiLab(outDir, viteUrl, calGiOpts);

  // 3. Multi-scene boot + ECP v2 readiness check on ALL 3 hero scenes: warehouse + sponza + bistro
  report.checks.heroScenesBoot = {};
  for (const key of ["warehouse", "sponza", "bistro"]) {
    const { spec } = resolveHeroScene(key);
    console.log(`[audit]   Boot & ECP v2 smoke check: ${spec.id}...`);
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `calibrate-boot-${key}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
      browser = launched.browser;
      const page = launched.page;
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      const status = await waitEcpReady(page, 120_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      await ecp(page, "visual", "wait_settle", { frames: 20 });
      const vram = await ecp(page, "arch", "vram_snapshot", {});
      const fg = await ecp(page, "arch", "audit_framegraph", {});
      const perf = await ecp(page, "perf", "capture", { frames: 12, warmup: 4, profile: "daily" });
      report.checks.heroScenesBoot[spec.id] = {
        ok: true,
        frameCount: status.frameCount,
        resolution: fg.temporal?.resolution ?? status.resolution ?? null,
        liveMiB: vram.liveMiB,
        activePasses: fg.summary?.activePasses ?? fg.passes?.length ?? null,
        culledPasses: fg.summary?.culledPasses ?? fg.culledPasses?.length ?? null,
        gpuMedianMs: perf.summary?.gpuMs?.p50 ?? perf.gpuMs?.p50 ?? perf.frames?.gpuMsP50 ?? null,
        pageErrors: errors
      };
    } catch (err) {
      report.checks.heroScenesBoot[spec.id] = { ok: false, error: String(err?.message || err) };
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // 4. Real NVIDIA Nsight Graphics GPU Trace capture verification on gi-lab (fast, light scene)
  if (!opts.skipNsight) {
    console.log("[audit]   Testing live NVIDIA Nsight Graphics GPU Trace capture via ngfx-mcp...");
    try {
      const nsDir = path.join(outDir, "nsight-calibration");
      const { receipt } = await captureNsightSession({
        activity: "trace",
        targetUrl: `${viteUrl}/modules/gi-lab/index.html?ecp=1&view=cornell`,
        outDir: nsDir,
        settleSec: 12,
        frames: 1,
        width: 960,
        height: 540,
        chromeExe: opts.chrome,
        label: "cal_gilab"
      });
      report.checks.nsightGpuTrace = {
        ok: true,
        copiedFiles: receipt.copiedFiles,
        entitiesDiscovered: receipt.entitiesDiscovered,
        analysisPath: receipt.analysisPath
      };
    } catch (err) {
      report.checks.nsightGpuTrace = { ok: false, error: String(err?.message || err) };
    }
  }

  const outPath = path.join(outDir, "batch0-calibration-receipt.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const manifest = loadToolchainManifest();

  const packet = {
    schema: "eengine-audit-packet-v2.1",
    generatedAt: new Date().toISOString(),
    mode: opts.mode,
    scene: opts.scene,
    outDir: opts.outDir,
    gpu: manifest.gpu,
    results: {}
  };

  if (opts.mode === "cpu") {
    packet.results.cpu = runCpuAudits(opts.outDir);
  } else {
    const vite = await ensureVite(opts.viteUrl);
    try {
      if (opts.mode === "calibrate") {
        packet.results.calibration = await runBatch0Calibration(opts.outDir, vite.url, opts);
      } else if (opts.mode === "white-furnace") {
        packet.results.stage0WhiteFurnace = runStage0WhiteFurnace(opts.outDir, vite.url, opts.chrome);
      } else if (opts.mode === "gi-lab") {
        packet.results.stage2GiLab = await runStage2GiLab(opts.outDir, vite.url, opts);
      } else if (opts.mode === "scene") {
        packet.results.scene = await runHeroSceneAudit(opts.outDir, vite.url, opts, opts.scene);
      } else if (opts.mode === "cold-start") {
        packet.results.coldStart = await runColdStartTimeline(opts.outDir, vite.url, opts, opts.scene);
      } else if (opts.mode === "temporal-suite") {
        packet.results.temporalSuite = await runTemporalSuite(opts.outDir, vite.url, opts, opts.scene);
      } else if (opts.mode === "vram-soak") {
        packet.results.vramSoak = await runVramSoak(opts.outDir, vite.url, opts, opts.scene);
      } else {
        throw new Error(`Unsupported --mode '${opts.mode}'`);
      }
    } finally {
      vite.stop();
    }
  }

  const packetPath = path.join(opts.outDir, "audit-packet.json");
  fs.writeFileSync(packetPath, JSON.stringify(packet, null, 2) + "\n", "utf8");
  console.log(`\n[audit] COMPLETE -> ${packetPath}`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
