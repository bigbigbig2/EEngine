#!/usr/bin/env node
/**
 * EEngine True Static + Pass-Isolation + 60 FPS Frame-Locked Motion + Live-Motion-Perf Forensics Runner.
 *
 * Unlike legacy run-audit.mjs (which waited 2+ static frames & unpaused AOV readbacks between steps),
 * this runner uses AgentBridge's frame-locked session.pause + session.step(dt=1/60) so EVERY captured
 * motion frame has TRUE non-zero velocity, ZERO extra settle frames, and 100% frame-aligned AOVs.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const OUT_ROOT = path.resolve(
  process.argv.includes("--out")
    ? process.argv[process.argv.indexOf("--out") + 1]
    : path.join(REPO_ROOT, ".local", "validation", "true-visual-motion-forensics")
);
fs.mkdirSync(OUT_ROOT, { recursive: true });

const { acquireGpuLock } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/ecp/gpu-lock.mjs")).href);
const { loadPlaywright, runAuditPython } = await import(
  pathToFileURL(path.join(REPO_ROOT, "tools/audit/toolchain-paths.mjs")).href
);
const { HERO_SCENES } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/audit/run-audit.mjs")).href);
const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const FORENSICS_PY = path.join(REPO_ROOT, "tools/audit/visual-motion-forensics.py");

const BASELINE_IMAGES = {
  warehouse: path.join(
    REPO_ROOT,
    ".local/validation/deep-audit-2026-12/raw/batch3-m10-m12/warehouse-deep/hero-after-95s/eengine_preview.png"
  ),
  sponza: path.join(
    REPO_ROOT,
    ".local/validation/deep-audit-2026-12/raw/batch1-m01-m04/sponza-hzb-ab/hzb_on/atrium/eengine_preview.png"
  ),
  bistro: path.join(
    REPO_ROOT,
    ".local/validation/deep-audit-2026-12/raw/batch2-m05-m09/scene-bistro-texture-compression/front/srgb.png"
  )
};

// Realistic 60 FPS continuous trajectories (smooth per-frame increments, ZERO teleport jumps!)
const TRUE_MOTION_SPECS = {
  warehouse: {
    basePos: [-5.07, 4.70, 88.00],
    baseTarget: [-29.07, 1.20, 66.00],
    fov: 50,
    panYawDegPerFrame: 0.65,
    whipYawDegPerFrame: 4.0,
    walkDeltaPerFrame: [-0.06, 0.0, -0.055]
  },
  sponza: {
    basePos: [-8.5, 5.2, 0.0],
    baseTarget: [4.0, 4.2, 0.0],
    fov: 48,
    panYawDegPerFrame: 0.75,
    whipYawDegPerFrame: 4.5,
    walkDeltaPerFrame: [0.07, 0.0, 0.025]
  },
  bistro: {
    basePos: [-12.0, 2.3, -4.5],
    baseTarget: [-2.0, 2.6, 2.0],
    fov: 48,
    panYawDegPerFrame: 0.70,
    whipYawDegPerFrame: 4.2,
    walkDeltaPerFrame: [0.065, 0.0, 0.03]
  }
};

function runPy(args) {
  const res = runAuditPython(FORENSICS_PY, args, { timeoutMs: 180_000 });
  const text = typeof res === "string" ? res : (res?.stdout ?? "");
  return JSON.parse(text.trim());
}

function writeNpyFromBase64(outPath, base64, shape, dtype) {
  const raw = Buffer.from(base64, "base64");
  const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  let header = `{'descr': '${dtype}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
  const magic = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]);
  const totalLen = magic.length + 2 + header.length + 1;
  const pad = (64 - (totalLen % 64)) % 64;
  header = header + " ".repeat(pad) + "\n";
  const hBuf = Buffer.from(header, "ascii");
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16LE(hBuf.length, 0);
  fs.writeFileSync(outPath, Buffer.concat([magic, lenBuf, hBuf, raw]));
}

async function spawnFreshVite(port = 5285) {
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    "cmd.exe",
    ["/c", "npx", "vite", "--config", "vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort", "--force"],
    { cwd: path.join(REPO_ROOT, "examples"), stdio: "ignore" }
  );
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/integrated/sponza/index.html`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        return {
          url,
          stop() {
            try {
              if (proc.pid) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
            } catch {}
          }
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Fresh Vite failed on port " + port);
}

async function launchBrowser() {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined,
    args: [
      "--force-device-scale-factor=1",
      "--force-high-performance-gpu",
      "--enable-webgpu-developer-features",
      "--enable-unsafe-webgpu"
    ]
  });
  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await context.newPage();
  return { browser, page };
}

async function ecp(page, d, a, p = {}) {
  return page.evaluate(async ({ d, a, p }) => globalThis.__EENGINE_ECP__.invoke(d, a, p), { d, a, p });
}

async function waitEcpReadyThenSettled(page, readyTimeoutMs = 90_000, settledCapMs = 45_000) {
  const readyDeadline = Date.now() + readyTimeoutMs;
  let st = null;
  while (Date.now() < readyDeadline) {
    try {
      const cur = await page.evaluate(async () =>
        globalThis.__EENGINE_ECP__ ? globalThis.__EENGINE_ECP__.invoke("session", "status", {}) : null
      );
      if (cur && cur.ready && cur.frameCount >= 4 && cur.hasSurfaceProducts) {
        st = cur;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!st) throw new Error("waitEcpReady timeout");
  const settleDeadline = Date.now() + settledCapMs;
  while (Date.now() < settleDeadline) {
    try {
      const cur = await page.evaluate(async () => globalThis.__EENGINE_ECP__.invoke("session", "status", {}));
      st = cur;
      if (cur?.refinementPhase === "view-settled") break;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return st;
}

function rotateTargetAroundPos(pos, target, yawDeg) {
  const dx = target[0] - pos[0];
  const dy = target[1] - pos[1];
  const dz = target[2] - pos[2];
  const rad = (yawDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [pos[0] + dx * c + dz * s, pos[1] + dy, pos[2] - dx * s + dz * c];
}

async function dumpChannels(page, dir, idx, channelSpecs) {
  const names = channelSpecs.map((c) => c[0]);
  const res = await ecp(page, "visual", "capture_aov_float", { channels: names, float32: true });
  for (const [ch, prefix, dtype, shapeFn] of channelSpecs) {
    const c = res?.channels?.[ch];
    if (c?.available && c.dataBase64) {
      writeNpyFromBase64(path.join(dir, `${prefix}_${idx}.npy`), c.dataBase64, shapeFn(c), dtype);
    }
  }
}

const masterReport = {
  timestamp: new Date().toISOString(),
  giLabRoi: null,
  scenes: {}
};

const SKIP_GILAB = process.argv.includes("--skip-gilab");
const STATIC_ONLY = process.argv.includes("--static-only");
const MOTION_MODES = process.argv.includes("--modes")
  ? new Set(process.argv[process.argv.indexOf("--modes") + 1].split(","))
  : null;

// ── Step 1: ROI-Partitioned gi-lab Cycles Forensics (CPU-only, ~3 s) ─────────
if (!SKIP_GILAB) {
  console.log("[forensics] Step 1: ROI-Partitioned gi-lab Cycles 96 spp Forensics...");
  const eeRoot = process.argv.includes("--gilab-ee")
    ? path.resolve(process.argv[process.argv.indexOf("--gilab-ee") + 1])
    : path.join(REPO_ROOT, ".local/validation/grand-final-2026-12/partC-gi-lab-5views/stage2-gi-lab");
  const cycRoot = path.join(
    REPO_ROOT,
    ".local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/stage2-gi-lab"
  );
  if (fs.existsSync(eeRoot) && fs.existsSync(cycRoot)) {
    masterReport.giLabRoi = runPy([
      "gilab-roi-forensics",
      "--ee-root", eeRoot,
      "--cycles-root", cycRoot,
      "--out", path.join(OUT_ROOT, "gilab-roi")
    ]);
    console.log("[forensics]   gi-lab ROI done!");
  }
}

// ── Step 2: 3 Hero Scenes Static Isolation + True 60 FPS Motion + Live Moving Perf ──
const vite = await spawnFreshVite(5285);
const sceneList = process.argv.includes("--scenes")
  ? process.argv[process.argv.indexOf("--scenes") + 1].split(",")
  : process.argv.includes("--scene")
    ? [process.argv[process.argv.indexOf("--scene") + 1]]
    : ["warehouse", "sponza", "bistro"];

try {
  for (const sceneKey of sceneList) {
    const spec = HERO_SCENES[sceneKey];
    const mSpec = TRUE_MOTION_SPECS[sceneKey];
    const sDir = path.join(OUT_ROOT, sceneKey);
    fs.mkdirSync(sDir, { recursive: true });
    console.log(`\n[forensics] === Scene [${spec.id}] ===`);

    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `forensics-${sceneKey}`, waitMs: 120_000 });
    let browser = null;
    try {
      const l = await launchBrowser();
      browser = l.browser;
      const page = l.page;
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      page.on("console", (m) => {
        if (m.type() === "error" && !m.text().includes("ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS") && !m.text().includes("failed to connect to websocket")) {
          errs.push(m.text());
        }
      });

      await page.goto(`${vite.url}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReadyThenSettled(page, 120_000, 45_000);
      await ecp(page, "visual", "set_ui_visible", { visible: false }).catch(() => {});
      // Wait for GI World SDF + async GiScreenProbes pipelines + initial SurfaceCache updates so
      // static_60hz & static-iso never catch cold-start GI crossfade activation mid-capture.
      const giWaitStart = Date.now();
      while (Date.now() - giWaitStart < 45_000) {
        const h = await ecp(page, "session", "health", {}).catch(() => null);
        const gi = h?.gi;
        if (!gi || !gi.enabled || (gi.worldReady && gi.screens > 0 && gi.probesPerUpdate > 0 && gi.worldUpdates >= 32)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      await ecp(page, "visual", "wait_settle", { frames: spec.settleFrames, waitVsmClean: true, timeoutMs: 25_000 }).catch(() => {});

      // 2A. Static Pass Isolation A/B at Default Hero Camera!
      console.log(`[forensics]   [${sceneKey}] 2A: Pass Isolation A/B (ALL ON / AO OFF / GI OFF / SSSR OFF / TAA OFF)...`);
      const isoDir = path.join(sDir, "static-iso");
      fs.mkdirSync(isoDir, { recursive: true });
      const curPng = path.join(isoDir, "current_all_on.png");
      await page.screenshot({ path: curPng });
      const perfStatic = await ecp(page, "perf", "capture", { frames: 32, warmup: 8, profile: "work" });

      const isoPngs = {};
      for (const [key, patchOff, patchOn] of [
        ["ao_off", { ao: false }, { ao: true }],
        ["gi_off", { gi: false }, { gi: true }],
        ["sssr_off", { sssr: false }, { sssr: true }],
        ["taa_off", { temporal: false }, { temporal: true }]
      ]) {
        await ecp(page, "perf", "set_effects", patchOff);
        await ecp(page, "visual", "wait_settle", { frames: 24, timeoutMs: 15_000 });
        const p = path.join(isoDir, `${key}.png`);
        await page.screenshot({ path: p });
        isoPngs[key] = p;
        await ecp(page, "perf", "set_effects", patchOn);
        await ecp(page, "visual", "wait_settle", { frames: 16, timeoutMs: 15_000 });
        if (key === "gi_off") {
          const giDeadline = Date.now() + 20_000;
          while (Date.now() < giDeadline) {
            try {
              const h = await ecp(page, "session", "health", {});
              if (h?.gi?.worldReady && h.gi.screens > 0 && h.gi.probesPerUpdate > 0 && h.gi.worldUpdates >= 32) {
                break;
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 200));
          }
          await ecp(page, "visual", "wait_settle", { frames: 24, timeoutMs: 15_000 });
        }
      }

      const staticRep = runPy([
        "static-forensics",
        "--label", sceneKey,
        "--current", curPng,
        ...(BASELINE_IMAGES[sceneKey] && fs.existsSync(BASELINE_IMAGES[sceneKey]) ? ["--baseline", BASELINE_IMAGES[sceneKey]] : []),
        "--ao-off", isoPngs.ao_off,
        "--gi-off", isoPngs.gi_off,
        "--sssr-off", isoPngs.sssr_off,
        "--taa-off", isoPngs.taa_off,
        "--out", path.join(sDir, "report-static")
      ]);
      const staticSharpness = staticRep.current?.sharpnessLaplacian || 0;

      // 2B. LIVE Unpaused Continuous Motion Perf (REAL moving GPU frame time!)
      let perfMoving = { gpuCommandMs: null, hostAttemptWallMs: null, topScopes: [] };
      const motionReports = {};
      if (!STATIC_ONLY) {
        console.log(`[forensics]   [${sceneKey}] 2B: Live Unpaused Continuous Motion GPU Perf...`);
        await ecp(page, "camera", "set", {
          position: mSpec.basePos,
          target: mSpec.baseTarget,
          fovDegrees: mSpec.fov,
          cut: true
        });
        await ecp(page, "visual", "wait_settle", { frames: 20 });

        // Start continuous rAF camera pan/walk inside the browser during perf.capture!
        await page.evaluate(({ basePos, baseTarget, yawPerF, walkPerF }) => {
          let f = 0;
          let active = true;
          globalThis.__STOP_MOTION_DRIVER__ = () => { active = false; };
          const tick = () => {
            if (!active) return;
            f++;
            // Smooth sinusoidal pan + gentle walk (real player mouse look + WASD!)
            const yaw = Math.sin(f * 0.045) * 18.0 * Math.PI / 180;
            const step = Math.sin(f * 0.03) * 14.0;
            const pos = [basePos[0] + walkPerF[0] * step, basePos[1], basePos[2] + walkPerF[2] * step];
            const dx = baseTarget[0] - basePos[0];
            const dy = baseTarget[1] - basePos[1];
            const dz = baseTarget[2] - basePos[2];
            const c = Math.cos(yaw);
            const s = Math.sin(yaw);
            const tgt = [pos[0] + dx * c + dz * s, pos[1] + dy, pos[2] - dx * s + dz * c];
            globalThis.__EENGINE_ECP__.invoke("camera", "set", { position: pos, target: tgt, cut: false }).catch(() => {});
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }, { basePos: mSpec.basePos, baseTarget: mSpec.baseTarget, yawPerF: mSpec.panYawDegPerFrame, walkPerF: mSpec.walkDeltaPerFrame });

        await new Promise((r) => setTimeout(r, 300));
        perfMoving = await ecp(page, "perf", "capture", { frames: 32, warmup: 8, profile: "work" });
        await page.evaluate(() => globalThis.__STOP_MOTION_DRIVER__?.());
      }

      // 2C. TRUE 60 FPS FRAME-LOCKED SINGLE-STEP MOTION SEQUENCES (session.pause + session.step(1/60))
      // Sequence 1: static_60hz (24 consecutive single-stepped frames -> 60 Hz boiling detector!)
      if (!STATIC_ONLY && (!MOTION_MODES || MOTION_MODES.has("static_60hz"))) {
        console.log(`[forensics]   [${sceneKey}] 2C-1: static_60hz (24 frame-locked steps + GI/SSSR AOVs)...`);
        const seqDir = path.join(sDir, "seq-static-60hz");
        fs.mkdirSync(seqDir, { recursive: true });
        await ecp(page, "camera", "set", {
          position: mSpec.basePos,
          target: mSpec.baseTarget,
          fovDegrees: mSpec.fov,
          cut: true
        });
        await ecp(page, "visual", "wait_settle", { frames: 24 });
        await ecp(page, "session", "pause", {});
        for (let i = 0; i < 24; i++) {
          const st = await ecp(page, "session", "step", { dt: 1 / 60, count: 1 });
          if (i === 0) console.log(`[forensics]     step check:`, JSON.stringify(st));
          const idx = String(i).padStart(3, "0");
          await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
          await dumpChannels(page, seqDir, idx, [
            ["indirect_diffuse", "gi", "<f4", (c) => [c.height, c.width, 4]],
            ["indirect_specular", "sssr", "<f4", (c) => [c.height, c.width, 4]]
          ]);
        }
        await ecp(page, "session", "resume", {});
        motionReports.static_60hz = runPy([
          "true-motion-forensics",
          "--label", `${sceneKey}_static60hz`,
          "--mode", "static-60hz",
          "--seq-dir", seqDir,
          "--out", path.join(sDir, "report-static-60hz")
        ]);
      }

      // Sequence 2: smooth_pan_60fps (28 consecutive frame-locked 0.7 deg/frame steps!)
      if (!STATIC_ONLY && (!MOTION_MODES || MOTION_MODES.has("smooth_pan"))) {
        console.log(`[forensics]   [${sceneKey}] 2C-2: smooth_pan_60fps (28 frame-locked steps, TRUE velocity)...`);
        const seqDir = path.join(sDir, "seq-smooth-pan");
        fs.mkdirSync(seqDir, { recursive: true });
        await ecp(page, "camera", "set", {
          position: mSpec.basePos,
          target: mSpec.baseTarget,
          fovDegrees: mSpec.fov,
          cut: true
        });
        await ecp(page, "visual", "wait_settle", { frames: 20 });
        await ecp(page, "session", "pause", {});
        for (let i = 0; i < 28; i++) {
          const tgt = rotateTargetAroundPos(mSpec.basePos, mSpec.baseTarget, i * mSpec.panYawDegPerFrame);
          await ecp(page, "camera", "set", { position: mSpec.basePos, target: tgt, fovDegrees: mSpec.fov, cut: false });
          await ecp(page, "session", "step", { dt: 1 / 60, count: 1 });
          const idx = String(i).padStart(3, "0");
          await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
          await dumpChannels(page, seqDir, idx, [
            ["velocity", "velocity", "<f4", (c) => [c.height, c.width, 4]],
            ["instance_id", "instance", "<u4", (c) => [c.height, c.width]]
          ]);
        }
        await ecp(page, "session", "resume", {});
        motionReports.smooth_pan_60fps = runPy([
          "true-motion-forensics",
          "--label", `${sceneKey}_smooth_pan`,
          "--mode", "smooth-pan",
          "--seq-dir", seqDir,
          "--static-sharpness", String(motionReports.static_60hz?.sharpnessStatic || staticSharpness),
          "--out", path.join(sDir, "report-smooth-pan")
        ]);
      }

      // Sequence 3: walk_strafe_60fps (28 consecutive frame-locked smooth walk steps!)
      if (!STATIC_ONLY && (!MOTION_MODES || MOTION_MODES.has("walk_strafe"))) {
        console.log(`[forensics]   [${sceneKey}] 2C-3: walk_strafe_60fps (28 frame-locked steps, TRUE velocity)...`);
        const seqDir = path.join(sDir, "seq-walk-strafe");
        fs.mkdirSync(seqDir, { recursive: true });
        await ecp(page, "camera", "set", {
          position: mSpec.basePos,
          target: mSpec.baseTarget,
          fovDegrees: mSpec.fov,
          cut: true
        });
        await ecp(page, "visual", "wait_settle", { frames: 20 });
        await ecp(page, "session", "pause", {});
        for (let i = 0; i < 28; i++) {
          const pos = [
            mSpec.basePos[0] + mSpec.walkDeltaPerFrame[0] * i,
            mSpec.basePos[1] + mSpec.walkDeltaPerFrame[1] * i,
            mSpec.basePos[2] + mSpec.walkDeltaPerFrame[2] * i
          ];
          const tgt = [
            mSpec.baseTarget[0] + mSpec.walkDeltaPerFrame[0] * i,
            mSpec.baseTarget[1] + mSpec.walkDeltaPerFrame[1] * i,
            mSpec.baseTarget[2] + mSpec.walkDeltaPerFrame[2] * i
          ];
          await ecp(page, "camera", "set", { position: pos, target: tgt, fovDegrees: mSpec.fov, cut: false });
          await ecp(page, "session", "step", { dt: 1 / 60, count: 1 });
          const idx = String(i).padStart(3, "0");
          await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
          await dumpChannels(page, seqDir, idx, [
            ["velocity", "velocity", "<f4", (c) => [c.height, c.width, 4]],
            ["instance_id", "instance", "<u4", (c) => [c.height, c.width]]
          ]);
        }
        await ecp(page, "session", "resume", {});
        motionReports.walk_strafe_60fps = runPy([
          "true-motion-forensics",
          "--label", `${sceneKey}_walk_strafe`,
          "--mode", "walk-strafe",
          "--seq-dir", seqDir,
          "--static-sharpness", String(motionReports.static_60hz?.sharpnessStatic || staticSharpness),
          "--out", path.join(sDir, "report-walk-strafe")
        ]);
      }

      // Sequence 4: fast_whip_60fps (20 consecutive frame-locked 4.2 deg/frame fast turns!)
      if (!STATIC_ONLY && (!MOTION_MODES || MOTION_MODES.has("fast_whip"))) {
        console.log(`[forensics]   [${sceneKey}] 2C-4: fast_whip_60fps (20 frame-locked steps, TRUE velocity)...`);
        const seqDir = path.join(sDir, "seq-fast-whip");
        fs.mkdirSync(seqDir, { recursive: true });
        await ecp(page, "camera", "set", {
          position: mSpec.basePos,
          target: mSpec.baseTarget,
          fovDegrees: mSpec.fov,
          cut: true
        });
        await ecp(page, "visual", "wait_settle", { frames: 20 });
        await ecp(page, "session", "pause", {});
        for (let i = 0; i < 20; i++) {
          const tgt = rotateTargetAroundPos(mSpec.basePos, mSpec.baseTarget, i * mSpec.whipYawDegPerFrame);
          await ecp(page, "camera", "set", { position: mSpec.basePos, target: tgt, fovDegrees: mSpec.fov, cut: false });
          await ecp(page, "session", "step", { dt: 1 / 60, count: 1 });
          const idx = String(i).padStart(3, "0");
          await page.screenshot({ path: path.join(seqDir, `frame_${idx}.png`) });
          await dumpChannels(page, seqDir, idx, [
            ["velocity", "velocity", "<f4", (c) => [c.height, c.width, 4]],
            ["instance_id", "instance", "<u4", (c) => [c.height, c.width]]
          ]);
        }
        await ecp(page, "session", "resume", {});
        motionReports.fast_whip_60fps = runPy([
          "true-motion-forensics",
          "--label", `${sceneKey}_fast_whip`,
          "--mode", "fast-whip",
          "--seq-dir", seqDir,
          "--static-sharpness", String(motionReports.static_60hz?.sharpnessStatic || staticSharpness),
          "--out", path.join(sDir, "report-fast-whip")
        ]);
      }

      masterReport.scenes[sceneKey] = {
        sceneId: spec.id,
        consoleErrors: errs,
        perfStatic: {
          gpuCommandMs: perfStatic.gpuCommandMs,
          hostWallMs: perfStatic.hostAttemptWallMs,
          topScopes: (perfStatic.topScopes || []).slice(0, 20).map((s) => ({ name: s.name, p50: s.p50Ms, p99: s.p99Ms }))
        },
        perfMoving: {
          gpuCommandMs: perfMoving.gpuCommandMs,
          hostWallMs: perfMoving.hostAttemptWallMs,
          topScopes: (perfMoving.topScopes || []).slice(0, 20).map((s) => ({ name: s.name, p50: s.p50Ms, p99: s.p99Ms }))
        },
        staticForensics: staticRep,
        motionForensics: motionReports
      };

      console.log(`[forensics]   [${sceneKey}] DONE SUMMARY:`, JSON.stringify({
        errs: errs.length,
        staticGpuP50: perfStatic.gpuCommandMs?.p50,
        movingGpuP50: perfMoving.gpuCommandMs?.p50,
        movingGpuP99: perfMoving.gpuCommandMs?.p99,
        boil60HzPctGt3: motionReports.static_60hz?.pctBoilingGt3,
        panVelPx: motionReports.smooth_pan_60fps?.meanVelocityPx,
        panWarpP95: motionReports.smooth_pan_60fps?.warpP95_255,
        panSharpRatio: motionReports.smooth_pan_60fps?.motionSharpnessRatio,
        whipVelPx: motionReports.fast_whip_60fps?.meanVelocityPx,
        whipWarpP95: motionReports.fast_whip_60fps?.warpP95_255,
        whipBlackHolePct: motionReports.fast_whip_60fps?.maxDisoccBlackHolePct
      }));
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  const outJson = path.join(OUT_ROOT, "master_visual_motion_forensics.json");
  fs.writeFileSync(outJson, JSON.stringify(masterReport, null, 2) + "\n", "utf8");
  console.log("\n[forensics] MASTER REPORT WRITTEN:", outJson);
} finally {
  vite.stop();
}
