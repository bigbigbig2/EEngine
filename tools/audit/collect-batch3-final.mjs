#!/usr/bin/env node
/**
 * Final 60s Batch 3 probe: Bistro rain-day puddle-low SSSR ON vs OFF + Transparency & Sky-Weather-Showcase health.
 */
import fs from "node:fs";
import path from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadPlaywright, runAuditPython } from "./toolchain-paths.mjs";
import { ensureVite, HERO_SCENES } from "./run-audit.mjs";

const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT_ROOT = path.join(REPO_ROOT, ".local", "validation", "deep-audit-2026-12", "raw", "batch3-m10-m12");
const VISUAL_SCRIPT = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");

async function launchBrowser(width = 960, height = 540) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined,
    args: ["--force-device-scale-factor=1", "--force-high-performance-gpu", "--enable-webgpu-developer-features", "--enable-unsafe-webgpu"]
  });
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  return { browser, context, page };
}

async function ecp(page, domain, action, args = {}) {
  return page.evaluate(async ({ d, a, p }) => globalThis.__EENGINE_ECP__.invoke(d, a, p), { d: domain, a: action, p: args });
}

async function waitEcpReady(page, timeoutMs = 120_000, minFrames = 4) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await page.evaluate(async () => globalThis.__EENGINE_ECP__?.invoke("session", "status", {}));
      if (st && st.ready && st.frameCount >= minFrames) return st;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`waitEcpReady timeout after ${timeoutMs}ms`);
}

async function captureAovPack(page, outDir, channels) {
  fs.mkdirSync(outDir, { recursive: true });
  const merged = { protocol: "ecp-aov-v2", channels: {} };
  for (const ch of channels) {
    const res = await ecp(page, "visual", "capture_aov_float", { channel: ch });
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
  const rawPath = path.join(outDir, "eengine_aov_raw.json");
  fs.writeFileSync(rawPath, JSON.stringify(merged), "utf8");
  runAuditPython(VISUAL_SCRIPT, ["pack-exr", "--input", rawPath, "--out", outDir]);
  fs.rmSync(rawPath, { force: true });
  return JSON.parse(fs.readFileSync(path.join(outDir, "eengine_aov_stats.json"), "utf8"));
}

async function main() {
  const vite = await ensureVite();
  const out = {};
  try {
    // 1. Bistro rain-day puddle-low SSSR ON vs OFF
    console.log("[b3-final] 1. Bistro puddle-low (mood=rain-day) SSSR ON vs OFF...");
    const biDir = path.join(OUT_ROOT, "bistro-rain-puddle-sssr-ab");
    fs.mkdirSync(biDir, { recursive: true });
    const spec = HERO_SCENES.bistro;
    const puddleVp = spec.viewpoints.find((v) => v.id === "puddle-low");
    {
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "b3-bistro-rain", waitMs: 120_000 });
      let browser = null;
      try {
        const launched = await launchBrowser(960, 540);
        browser = launched.browser;
        const page = launched.page;
        await page.goto(`${vite.url}${spec.path}&mood=rain-day`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        await waitEcpReady(page, 120_000, 4);
        await ecp(page, "visual", "set_ui_visible", { visible: false });
        await ecp(page, "camera", "set", { position: puddleVp.position, target: puddleVp.target, fovDegrees: puddleVp.fovDegrees, cut: true });
        await ecp(page, "visual", "wait_settle", { frames: 28, waitVsmClean: true, timeoutMs: 25_000 });
        const sssrSettingsOn = await page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.screenSpaceReflectionsSettings ?? null);
        const onAov = await captureAovPack(page, path.join(biDir, "rain_sssr_on"), ["linear_hdr", "indirect_specular", "roughness_metallic"]);
        const onPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });
        const puddleProbe = await ecp(page, "visual", "inspect_pixel_full", { x: 480, y: 420 }).catch((e) => ({ error: String(e) }));
        await page.screenshot({ path: path.join(biDir, "rain_sssr_on.png") });

        await ecp(page, "perf", "set_effects", { sssr: false });
        await ecp(page, "visual", "wait_settle", { frames: 16, waitVsmClean: true, timeoutMs: 20_000 });
        const offAov = await captureAovPack(page, path.join(biDir, "rain_sssr_off"), ["linear_hdr", "indirect_specular"]);
        const offPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });
        await page.screenshot({ path: path.join(biDir, "rain_sssr_off.png") });

        const diffDir = path.join(biDir, "diff_rain_puddle_sssr");
        fs.mkdirSync(diffDir, { recursive: true });
        runAuditPython(VISUAL_SCRIPT, [
          "diff-ablation",
          "--on", onAov.exrPath,
          "--off", offAov.exrPath,
          "--out", diffDir,
          "--label", "bistro_rain_puddle_sssr",
          "--channel", "linear_hdr"
        ]);
        const diffJson = fs.readdirSync(diffDir).find((f) => f.endsWith(".json"));
        const diffReport = diffJson ? JSON.parse(fs.readFileSync(path.join(diffDir, diffJson), "utf8")) : null;
        out.bistroRainPuddleSssrAB = { sssrSettingsOn, onAov, onPerf, offAov, offPerf, puddleProbe, diffReport };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    // 2. Module examples boot check
    console.log("[b3-final] 2. Transparency & Sky-Weather-Showcase boot health check...");
    out.moduleHealth = {};
    for (const mod of [
      { id: "transparency", urlPath: "/modules/transparency/index.html" },
      { id: "sky-weather-showcase", urlPath: "/modules/sky-weather-showcase/index.html" }
    ]) {
      const modDir = path.join(OUT_ROOT, `module-${mod.id}`);
      fs.mkdirSync(modDir, { recursive: true });
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `b3-mod-${mod.id}`, waitMs: 120_000 });
      let browser = null;
      try {
        const launched = await launchBrowser(960, 540);
        browser = launched.browser;
        const page = launched.page;
        const pageErrors = [];
        const consoleErrors = [];
        page.on("pageerror", (e) => pageErrors.push(String(e)));
        page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
        await page.goto(`${vite.url}${mod.urlPath}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await new Promise((r) => setTimeout(r, 8000));
        await page.screenshot({ path: path.join(modDir, "preview.png") });
        const canvasStats = await page.evaluate(async () => {
          const c = document.querySelector("canvas");
          if (!c) return { found: false };
          const bmp = await createImageBitmap(c);
          const off = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx = off.getContext("2d");
          ctx.drawImage(bmp, 0, 0);
          const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
          let r = 0, g = 0, b = 0, nz = 0;
          const n = bmp.width * bmp.height;
          for (let i = 0; i < d.length; i += 4) {
            r += d[i]; g += d[i + 1]; b += d[i + 2];
            if (d[i] + d[i + 1] + d[i + 2] > 6) nz++;
          }
          bmp.close();
          return { found: true, w: bmp.width, h: bmp.height, meanRgb: [+(r/n).toFixed(1), +(g/n).toFixed(1), +(b/n).toFixed(1)], nonZeroPct: +((100*nz)/n).toFixed(1) };
        });
        out.moduleHealth[mod.id] = { pageErrors, consoleErrors, canvasStats };
      } catch (e) {
        out.moduleHealth[mod.id] = { error: String(e) };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    const p = path.join(OUT_ROOT, "batch3-final-probe.json");
    fs.writeFileSync(p, JSON.stringify(out, null, 2), "utf8");
    console.log("[b3-final] COMPLETE ->", p);
  } finally {
    vite.stop();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
