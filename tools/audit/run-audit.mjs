#!/usr/bin/env node
/**
 * EEngine Unified 5-Layer Agent Rendering Audit Orchestrator (ECP v2).
 *
 * Strictly serializes every GPU phase on `.local/gpu-lock.json` (4 GB GTX 1650 Ti safe!)
 * and produces a single machine-readable `audit-packet.json` + 1:1 256x256 microscope PNG pack.
 *
 * Usage:
 *   node tools/audit/run-audit.mjs --mode cpu
 *   node tools/audit/run-audit.mjs --mode white-furnace
 *   node tools/audit/run-audit.mjs --mode gi-lab --views cornell,alcove,specular,thinwall
 *   node tools/audit/run-audit.mjs --mode warehouse
 *   node tools/audit/run-audit.mjs --mode full
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadToolchainManifest, loadPlaywright, runAuditPython, runBlenderHeadless } from "./toolchain-paths.mjs";
import { buildMcpServersConfig, verifyNsightMcpReady } from "./gpu-capture-helpers.mjs";

const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

function parseArgs(argv) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const opts = {
    mode: "full",
    outDir: path.join(REPO_ROOT, ".local", "validation", `audit-${stamp}`),
    views: ["cornell", "alcove", "specular", "thinwall"],
    width: 960,
    height: 540,
    cyclesSamples: 96,
    seqFrames: 18,
    viteUrl: null,
    chrome: process.env.EENGINE_CHROME || DEFAULT_CHROME
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--views") opts.views = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--width") opts.width = Number(argv[++i]);
    else if (a === "--height") opts.height = Number(argv[++i]);
    else if (a === "--samples") opts.cyclesSamples = Number(argv[++i]);
    else if (a === "--seq-frames") opts.seqFrames = Number(argv[++i]);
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

async function ensureVite(existingUrl) {
  if (existingUrl) {
    return { url: existingUrl, stop() {} };
  }
  // Prefer already-running local Vite on 5173 if alive
  try {
    const r = await fetch("http://127.0.0.1:5173/", { signal: AbortSignal.timeout(1200) });
    if (r.ok || r.status === 404) {
      return { url: "http://127.0.0.1:5173", stop() {} };
    }
  } catch {
    // start our own isolated Vite server
  }
  const port = 5283;
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    process.platform === "win32" ? "cmd.exe" : "npx",
    process.platform === "win32"
      ? ["/c", "npx", "vite", "--config", "examples/vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort"]
      : ["vite", "--config", "examples/vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort"],
    { cwd: REPO_ROOT, stdio: "ignore" }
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

async function waitEcpReady(page, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await page.evaluate(async () => {
        const b = globalThis.__EENGINE_ECP__;
        if (!b) return null;
        return b.invoke("session", "status", {});
      });
      if (status && status.ready && status.frameCount >= 4 && status.hasSurfaceProducts) {
        return status;
      }
    } catch {
      // page still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for __EENGINE_ECP__ ready after ${timeoutMs}ms`);
}

function writeNpyFromBase64(outPath, base64, shape, dtypeTag) {
  // Minimal NumPy .npy v1.0 writer (float32 '<f4' or uint32 '<u4')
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

async function recordMotionSequence(page, seqDir, { startPos, endPos, startTarget, endTarget, frames = 16, captureMv = true }) {
  fs.mkdirSync(seqDir, { recursive: true });
  await ecp(page, "camera", "set", { position: startPos, target: startTarget, cut: true });
  await ecp(page, "visual", "wait_settle", { frames: 12 });

  for (let i = 0; i < frames; i++) {
    const t = frames <= 1 ? 0 : i / (frames - 1);
    await ecp(page, "camera", "sweep_step", { startPos, endPos, startTarget, endTarget, t });
    await ecp(page, "visual", "wait_settle", { frames: 2 });
    const idx = String(i).padStart(3, "0");
    await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
    if (captureMv) {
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
  }
}

// ── Phase 1: CPU Audits (Shader ISA + Architecture + MCP Config) ─────────────

function runCpuAudits(outDir) {
  console.log("[audit] Phase 1: CPU-only Shader ISA + Architecture + Nsight MCP readiness...");
  const isaDir = path.join(outDir, "layer4-shader-isa");
  const archDir = path.join(outDir, "layer5-arch");
  runNodeScript("tools/audit/shader-isa-audit.mjs", ["--out", isaDir]);
  runNodeScript("tools/audit/arch-audit.mjs", ["--out", archDir]);

  const mcpOut = path.join(REPO_ROOT, ".local", "tools", "mcp-servers-config.json");
  fs.writeFileSync(mcpOut, JSON.stringify(buildMcpServersConfig(), null, 2) + "\n", "utf8");
  const nsight = verifyNsightMcpReady();

  return {
    shaderIsa: JSON.parse(fs.readFileSync(path.join(isaDir, "shader-isa-report.json"), "utf8")),
    archAudit: JSON.parse(fs.readFileSync(path.join(archDir, "arch-audit-report.json"), "utf8")),
    nsightMcp: nsight,
    mcpConfigPath: mcpOut
  };
}

// ── Phase 2: Stage 0 White Furnace (Serial GPU) ──────────────────────────────

function runStage0WhiteFurnace(outDir, viteUrl, chromeExe) {
  console.log("[audit] Phase 2: Stage 0 White Furnace Energy Conservation Oracle...");
  const wfDir = path.join(outDir, "stage0-white-furnace");
  runNodeScript("tools/audit/white-furnace-audit.mjs", [
    "--out", wfDir,
    "--vite-url", viteUrl,
    "--chrome", chromeExe
  ]);
  return JSON.parse(fs.readFileSync(path.join(wfDir, "white_furnace_report.json"), "utf8"));
}

// ── Phase 3: Stage 2 Controlled gi-lab (Cycles AOV vs EEngine AOV + CVVDP) ───

async function runStage2GiLab(outDir, viteUrl, opts) {
  console.log(`[audit] Phase 3: Stage 2 gi-lab Cycles AOV vs EEngine AOV (${opts.views.join(", ")})...`);
  const stageDir = path.join(outDir, "stage2-gi-lab");
  fs.mkdirSync(stageDir, { recursive: true });
  const cyclesScript = path.join(REPO_ROOT, "tools", "audit", "blender-cycles-aov.py");
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");

  // Step 3A: Render Cycles GPU ground-truth AOV EXRs FIRST (strict GPU serialization!)
  const cyclesPaths = {};
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-cycles-gi-lab", waitMs: 120_000 });
    try {
      for (const view of opts.views) {
        const vDir = path.join(stageDir, view, "cycles");
        const exrOut = path.join(vDir, "cycles_aov.exr");
        fs.mkdirSync(vDir, { recursive: true });
        if (fs.existsSync(exrOut) && fs.statSync(exrOut).size > 10000) {
          console.log(`[audit]   Reusing existing Cycles AOV EXR: gi-lab/${view}`);
          cyclesPaths[view] = exrOut;
          continue;
        }
        console.log(`[audit]   Cycles CUDA render: gi-lab/${view} (${opts.width}x${opts.height} @ ${opts.cyclesSamples} spp)...`);
        runBlenderHeadless(cyclesScript, [
          "--scene", "gi-lab",
          "--view", view,
          "--lighting", "authored",
          "--sun-elevation", "52",
          "--sun-azimuth", "64",
          "--sun-intensity", "2.5",
          "--world-radiance", "0.08",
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

  // Step 3B: Capture EEngine ECP v2 linear AOVs + motion sequence (strict GPU serialization!)
  const eengineRawPaths = {};
  const giLabExtras = {};
  const seqDir = path.join(stageDir, "cornell", "temporal_seq");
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

      // Force lighting-preset = 'authored' so sun + 0.08 constant dome match Cycles 1:1!
      await page.evaluate(() => {
        const sel = document.querySelector('select[data-control="lighting-preset"], select[name="lighting-preset"]');
        if (sel) {
          sel.value = "authored";
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
      await ecp(page, "scene", "patch_lookdev", {
        environment: { source: "authored", solarEnabled: true, sunIntensity: 2.5 },
        exposure: { autoExposure: false, fixedExposure: 1.0, displayExposure: 1.0 }
      }).catch(() => {});
      await ecp(page, "visual", "wait_settle", { frames: 24 });

      const aovChannels = [
        "linear_hdr",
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

      for (const view of opts.views) {
        console.log(`[audit]   EEngine ECP v2 AOV capture: gi-lab/${view}...`);
        await ecp(page, "camera", "preset", { name: view }).catch(async () => {
          // Fallback camera poses if preset selector isn't registered
          const poses = {
            cornell: { position: [-0.35, 2.65, 8.1], target: [0.65, 2.2, -1.6] },
            alcove: { position: [3.2, 2.05, 1.35], target: [9.2, 1.85, -0.35] },
            specular: { position: [-5.1, 2.25, 3.65], target: [-8.6, 1.0, -1.5] },
            thinwall: { position: [-3.2, 1.55, -7.2], target: [-3.2, 1.45, -10.5] }
          };
          if (poses[view]) await ecp(page, "camera", "set", { ...poses[view], fovDegrees: 48, cut: true });
        });
        await ecp(page, "visual", "wait_settle", { frames: 24 });
        const vDir = path.join(stageDir, view, "eengine");
        fs.mkdirSync(vDir, { recursive: true });
        await page.screenshot({ path: path.join(vDir, "eengine_srgb.png") });
        eengineRawPaths[view] = await captureAovPack(page, vDir, aovChannels);
        const anomalies = await ecp(page, "visual", "scan_anomalies", { fireflyThreshold: 100 });
        const centerProbe = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 });
        giLabExtras[view] = { anomalies, centerProbe };
      }

      giLabExtras.frameGraph = await ecp(page, "arch", "audit_framegraph", {});
      giLabExtras.health = await ecp(page, "session", "health", {});
      giLabExtras.consoleErrors = consoleErrors;

      // Record deterministic pan sequence in Cornell hall for ColorVideoVDP + Motion-Warp!
      console.log(`[audit]   Recording gi-lab/cornell deterministic ${opts.seqFrames}-frame pan sequence...`);
      await recordMotionSequence(page, seqDir, {
        startPos: [-1.4, 2.55, 7.6],
        endPos: [1.4, 2.55, 7.2],
        startTarget: [0.3, 2.1, -1.8],
        endTarget: [0.8, 2.1, -1.8],
        frames: opts.seqFrames,
        captureMv: true
      });
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // Step 3C: Pack EXRs, compute NVIDIA HDR-FLIP + Top-5 1:1 Microscopes + ColorVideoVDP (serial GPU!)
  const viewReports = {};
  let temporalReport = null;
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-python-gi-lab", waitMs: 120_000 });
    try {
      for (const view of opts.views) {
        const eeDir = path.join(stageDir, view, "eengine");
        const cmpDir = path.join(stageDir, view, "compare");
        console.log(`[audit]   HDR-FLIP + Top-5 1:1 Microscope: gi-lab/${view}...`);
        runAuditPython(visualScript, ["pack-exr", "--input", eengineRawPaths[view], "--out", eeDir]);
        // Delete large raw base64 JSON after packing compact multi-layer EXR!
        fs.rmSync(eengineRawPaths[view], { force: true });
        runAuditPython(visualScript, [
          "compare-aov",
          "--ref", cyclesPaths[view],
          "--test", path.join(eeDir, "eengine_aov.exr"),
          "--out", cmpDir,
          "--tile-size", "256",
          "--top-k", "5",
          "--iqa"
        ]);
        viewReports[view] = {
          eengineStats: JSON.parse(fs.readFileSync(path.join(eeDir, "eengine_aov_stats.json"), "utf8")),
          flipCompare: JSON.parse(fs.readFileSync(path.join(cmpDir, "aov_flip_report.json"), "utf8")),
          anomalies: giLabExtras[view]?.anomalies ?? null,
          centerProbe: giLabExtras[view]?.centerProbe ?? null
        };
      }

      console.log("[audit]   ColorVideoVDP (CUDA) + Motion-Warp Residual: gi-lab/cornell...");
      const tmpOut = path.join(stageDir, "cornell", "temporal_report");
      runAuditPython(visualScript, [
        "temporal-audit",
        "--seq-dir", seqDir,
        "--out", tmpOut,
        "--fps", "60",
        "--max-cvvdp-frames", "16",
        "--iqa"
      ]);
      temporalReport = JSON.parse(fs.readFileSync(path.join(tmpOut, "temporal_audit_report.json"), "utf8"));
    } finally {
      lock.release();
    }
  }

  return {
    views: viewReports,
    temporalPan: temporalReport,
    frameGraph: giLabExtras.frameGraph,
    health: giLabExtras.health,
    consoleErrors: giLabExtras.consoleErrors
  };
}

// ── Phase 4: Stage 3 simready-warehouse Full 5-Layer Audit ───────────────────

async function runStage3Warehouse(outDir, viteUrl, opts) {
  console.log("[audit] Phase 4: Stage 3 simready-warehouse 5-Layer Audit (AOV + Temporal + Perfetto + FrameGraph + VRAM Soak)...");
  const whDir = path.join(outDir, "stage3-simready-warehouse");
  fs.mkdirSync(whDir, { recursive: true });
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");
  const perfettoScript = path.join(REPO_ROOT, "tools", "audit", "perfetto-trace-audit.py");

  const tracePath = path.join(whDir, "warehouse_dawn_trace.json");
  const seqDir = path.join(whDir, "temporal_seq");
  const aovRawByVp = {};
  const whData = { viewpoints: {} };

  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-warehouse", waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchWebGpuBrowser(opts.chrome, opts.width, opts.height);
      browser = launched.browser;
      const page = launched.page;
      const consoleErrors = [];
      page.on("pageerror", (e) => consoleErrors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

      const cdp = await launched.context.newCDPSession(page);
      const url = `${viteUrl}/integrated/simready-warehouse/index.html?ecp=1`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false });

      // Allow initial streaming & VSM convergence (settled state)
      await ecp(page, "visual", "wait_settle", { frames: 60, waitVsmClean: true, timeoutMs: 25_000 });

      whData.vramBeforeRoam = await ecp(page, "arch", "vram_snapshot", {});
      whData.frameGraph = await ecp(page, "arch", "audit_framegraph", {});

      // Capture GPU timestamp perf at Hero view
      console.log("[audit]   Capturing warehouse GPU timestamps (perf.capture)...");
      whData.perfHero = await ecp(page, "perf", "capture", { frames: 24, warmup: 8, profile: "daily" });

      // Start Chrome CDP Dawn/V8 trace during active rendering & camera motion
      const traceChunks = [];
      let traceResolve;
      const traceComplete = new Promise((res) => { traceResolve = res; });
      cdp.on("Tracing.dataCollected", (ev) => {
        if (Array.isArray(ev.value)) traceChunks.push(...ev.value);
      });
      cdp.on("Tracing.tracingComplete", () => traceResolve());
      await cdp.send("Tracing.start", {
        categories: "disabled-by-default-gpu.dawn,gpu,v8,toplevel,latency,devtools.timeline",
        transferMode: "ReportEvents"
      });

      const heroCam = await ecp(page, "camera", "get", {});
      const vps = [
        { id: "vp1_hero", pose: { position: heroCam.position, target: heroCam.target } },
        { id: "vp2_aisle", pose: { position: [heroCam.position[0] + 5.5, heroCam.position[1], heroCam.position[2] - 4.0], target: [heroCam.target[0] + 4.0, heroCam.target[1], heroCam.target[2] - 6.0] } }
      ];

      const aovChannels = [
        "linear_hdr",
        "albedo",
        "normal",
        "roughness_metallic",
        "local_direct",
        "indirect_diffuse",
        "gi_sky_vis",
        "indirect_specular",
        "ao",
        "depth_linear"
      ];

      for (const vp of vps) {
        console.log(`[audit]   Capturing warehouse linear AOVs: ${vp.id}...`);
        await ecp(page, "camera", "set", { ...vp.pose, cut: true });
        await ecp(page, "visual", "wait_settle", { frames: 24 });
        const vpDir = path.join(whDir, vp.id);
        fs.mkdirSync(vpDir, { recursive: true });
        await page.screenshot({ path: path.join(vpDir, "srgb.png") });
        aovRawByVp[vp.id] = await captureAovPack(page, vpDir, aovChannels);
        const anomalies = await ecp(page, "visual", "scan_anomalies", { fireflyThreshold: 100 });
        const probeCenter = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 });
        const probeFloor = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.8 });
        whData.viewpoints[vp.id] = { anomalies, probeCenter, probeFloor };
      }

      // Deterministic aisle sweep sequence for ColorVideoVDP + Motion-Warp Residual
      console.log(`[audit]   Recording warehouse ${opts.seqFrames}-frame aisle sweep + MV...`);
      await recordMotionSequence(page, seqDir, {
        startPos: heroCam.position,
        endPos: [heroCam.position[0] + 4.0, heroCam.position[1], heroCam.position[2] - 3.5],
        startTarget: heroCam.target,
        endTarget: [heroCam.target[0] + 3.0, heroCam.target[1], heroCam.target[2] - 4.0],
        frames: opts.seqFrames,
        captureMv: true
      });

      await cdp.send("Tracing.end");
      await Promise.race([traceComplete, new Promise((r) => setTimeout(r, 15_000))]);
      fs.writeFileSync(tracePath, JSON.stringify({ traceEvents: traceChunks }), "utf8");

      whData.vramAfterRoam = await ecp(page, "arch", "vram_snapshot", {});
      whData.frameGraphAfterRoam = await ecp(page, "arch", "audit_framegraph", {});
      whData.health = await ecp(page, "session", "health", {});
      whData.consoleErrors = consoleErrors;
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // Compute VRAM soak delta across roam
  const beforeMap = new Map((whData.vramBeforeRoam?.owners || []).map((o) => [o.owner, o.bytes]));
  const vramGrowthOwners = (whData.vramAfterRoam?.owners || [])
    .map((o) => ({
      owner: o.owner,
      beforeMiB: Number(((beforeMap.get(o.owner) || 0) / 1048576).toFixed(3)),
      afterMiB: o.miB,
      deltaMiB: Number(((o.bytes - (beforeMap.get(o.owner) || 0)) / 1048576).toFixed(3))
    }))
    .filter((x) => Math.abs(x.deltaMiB) >= 0.05)
    .sort((a, b) => b.deltaMiB - a.deltaMiB);
  whData.vramSoakDelta = {
    beforeLiveMiB: whData.vramBeforeRoam?.liveMiB ?? 0,
    afterLiveMiB: whData.vramAfterRoam?.liveMiB ?? 0,
    deltaLiveMiB: Number(((whData.vramAfterRoam?.liveMiB ?? 0) - (whData.vramBeforeRoam?.liveMiB ?? 0)).toFixed(3)),
    topGrowingOwners: vramGrowthOwners.slice(0, 12)
  };

  // Analyze Perfetto Dawn trace (CPU)
  console.log("[audit]   Analyzing Chrome CDP Dawn/V8 trace (Perfetto analyzer)...");
  const traceReportPath = path.join(whDir, "perfetto_dawn_report.json");
  runAuditPython(perfettoScript, ["--trace", tracePath, "--out", traceReportPath]);
  whData.perfettoTrace = JSON.parse(fs.readFileSync(traceReportPath, "utf8"));
  // Remove huge raw trace JSON after summary to keep disk tidy? Keep path or remove if > 80MB
  try {
    if (fs.statSync(tracePath).size > 80 * 1024 * 1024) fs.rmSync(tracePath, { force: true });
  } catch { /* ignore */ }

  // Pack warehouse EXRs & run ColorVideoVDP + Motion-Warp Residual (serial GPU!)
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "audit-python-warehouse", waitMs: 120_000 });
    try {
      for (const [vpId, rawPath] of Object.entries(aovRawByVp)) {
        const vpDir = path.join(whDir, vpId);
        runAuditPython(visualScript, ["pack-exr", "--input", rawPath, "--out", vpDir]);
        fs.rmSync(rawPath, { force: true });
        whData.viewpoints[vpId].aovStats = JSON.parse(
          fs.readFileSync(path.join(vpDir, "eengine_aov_stats.json"), "utf8")
        );
      }
      console.log("[audit]   Running ColorVideoVDP (CUDA) + Motion-Warp Residual on warehouse sweep...");
      const tmpOut = path.join(whDir, "temporal_report");
      runAuditPython(visualScript, [
        "temporal-audit",
        "--seq-dir", seqDir,
        "--out", tmpOut,
        "--fps", "60",
        "--max-cvvdp-frames", "16",
        "--iqa"
      ]);
      whData.temporalSweep = JSON.parse(fs.readFileSync(path.join(tmpOut, "temporal_audit_report.json"), "utf8"));
    } finally {
      lock.release();
    }
  }

  return whData;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const manifest = loadToolchainManifest();

  const packet = {
    schema: "eengine-audit-packet-v2",
    generatedAt: new Date().toISOString(),
    mode: opts.mode,
    outDir: opts.outDir,
    gpu: manifest.gpu,
    results: {}
  };

  if (opts.mode === "cpu" || opts.mode === "full") {
    packet.results.cpu = runCpuAudits(opts.outDir);
  }

  let vite = null;
  const needsVite = ["white-furnace", "gi-lab", "warehouse", "full"].includes(opts.mode);
  try {
    if (needsVite) {
      vite = await ensureVite(opts.viteUrl);
    }
    if (opts.mode === "white-furnace" || opts.mode === "full") {
      packet.results.stage0WhiteFurnace = runStage0WhiteFurnace(opts.outDir, vite.url, opts.chrome);
    }
    if (opts.mode === "gi-lab" || opts.mode === "full") {
      packet.results.stage2GiLab = await runStage2GiLab(opts.outDir, vite.url, opts);
    }
    if (opts.mode === "warehouse" || opts.mode === "full") {
      packet.results.stage3Warehouse = await runStage3Warehouse(opts.outDir, vite.url, opts);
    }
  } finally {
    if (vite) vite.stop();
  }

  const packetPath = path.join(opts.outDir, "audit-packet.json");
  fs.writeFileSync(packetPath, JSON.stringify(packet, null, 2) + "\n", "utf8");
  console.log(`\n[audit] COMPLETE -> ${packetPath}`);
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
