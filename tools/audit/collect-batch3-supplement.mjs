#!/usr/bin/env node
/**
 * Batch 3 Supplemental Collector (Phases 2, 3, 5 fixed cleanly, reusing Phase 4's 12-trajectory results).
 * Strictly GPU-serialized on `.local/gpu-lock.json`.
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
      const b = globalThis.__EENGINE_ECP__;
      if (!b) throw new Error("__EENGINE_ECP__ missing");
      return b.invoke(d, a, p);
    },
    { d: domain, a: action, p: args }
  );
}

async function waitEcpReady(page, timeoutMs = 120_000, minFrames = 4) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await page.evaluate(async () => {
        const b = globalThis.__EENGINE_ECP__;
        return b ? b.invoke("session", "status", {}) : null;
      });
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

async function readGiReady(page) {
  try {
    const diag = await ecp(page, "graph", "diagnostics", {});
    return { giWorldReady: diag?.gi?.worldReady ?? null, gi: diag?.gi ?? null };
  } catch {
    const st = await ecp(page, "session", "status", {}).catch(() => null);
    return { giWorldReady: st?.giWorldReady ?? null, gi: null };
  }
}

async function main() {
  const vite = await ensureVite();
  const supp = { generatedAt: new Date().toISOString() };
  try {
    // 1. Warehouse hall-overview TAA ON vs OFF isolation
    console.log("[batch3-supp] 1. Warehouse hall-overview TAA ON vs OFF isolation...");
    {
      const whDir = path.join(OUT_ROOT, "warehouse-taa-isolation");
      fs.mkdirSync(whDir, { recursive: true });
      const spec = HERO_SCENES.warehouse;
      const hallVp = spec.viewpoints.find((v) => v.id === "hall-overview");
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-wh-taa", waitMs: 120_000 });
      let browser = null;
      try {
        const launched = await launchBrowser(960, 540);
        browser = launched.browser;
        const page = launched.page;
        await page.goto(`${vite.url}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        await waitEcpReady(page, 120_000, 4);
        await ecp(page, "visual", "set_ui_visible", { visible: false });
        await ecp(page, "camera", "set", { position: hallVp.position, target: hallVp.target });
        await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
        const taaOn = await captureAovPack(page, path.join(whDir, "taa_on"), ["pre_taa_hdr", "linear_hdr"]);
        await ecp(page, "perf", "set_effects", { temporal: false });
        await ecp(page, "visual", "wait_settle", { frames: 12, waitVsmClean: true, timeoutMs: 20_000 });
        const taaOff = await captureAovPack(page, path.join(whDir, "taa_off"), ["pre_taa_hdr", "linear_hdr"]);
        supp.warehouseTaaIsolation = { taaOn, taaOff };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    // 2. Sponza post-giWorldReady GI ON/OFF + SSSR ON/OFF A/B
    console.log("[batch3-supp] 2. Sponza (post-giWorldReady) GI & SSSR A/B...");
    {
      const spDir = path.join(OUT_ROOT, "sponza-gi-sssr-ab");
      fs.mkdirSync(spDir, { recursive: true });
      const spec = HERO_SCENES.sponza;
      const vps = spec.viewpoints.filter((v) => v.id === "atrium" || v.id === "arcade");
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-sponza-ab", waitMs: 120_000 });
      let browser = null;
      try {
        const launched = await launchBrowser(960, 540);
        browser = launched.browser;
        const page = launched.page;
        await page.goto(`${vite.url}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        await waitEcpReady(page, 120_000, 4);
        await ecp(page, "visual", "set_ui_visible", { visible: false });
        const t0 = Date.now();
        let giReadyAtSec = null;
        while ((Date.now() - t0) / 1000 < 35) {
          const gi = await readGiReady(page);
          if (gi.giWorldReady === true) {
            giReadyAtSec = +((Date.now() - t0) / 1000).toFixed(1);
            break;
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
        console.log(`[batch3-supp]   Sponza giReadyAtSec=${giReadyAtSec}`);
        await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
        const legs = { baseline: {}, giOff: {}, ssrOff: {} };

        for (const vp of vps) {
          await ecp(page, "camera", "set", { position: vp.position, target: vp.target });
          await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
          legs.baseline[vp.id] = {
            aov: await captureAovPack(page, path.join(spDir, "baseline", vp.id), ["linear_hdr", "indirect_diffuse", "indirect_specular"]),
            perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
          };
        }
        await ecp(page, "perf", "set_effects", { gi: false });
        for (const vp of vps) {
          await ecp(page, "camera", "set", { position: vp.position, target: vp.target });
          await ecp(page, "visual", "wait_settle", { frames: 16, waitVsmClean: true, timeoutMs: 20_000 });
          legs.giOff[vp.id] = {
            aov: await captureAovPack(page, path.join(spDir, "gi_off", vp.id), ["linear_hdr", "indirect_diffuse", "indirect_specular"]),
            perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
          };
        }
        await ecp(page, "perf", "set_effects", { gi: true, sssr: false });
        // Wait for GI to become ready again after re-enabling
        const t1 = Date.now();
        while ((Date.now() - t1) / 1000 < 25) {
          const gi = await readGiReady(page);
          if (gi.giWorldReady === true) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        for (const vp of vps) {
          await ecp(page, "camera", "set", { position: vp.position, target: vp.target });
          await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
          legs.ssrOff[vp.id] = {
            aov: await captureAovPack(page, path.join(spDir, "ssr_off", vp.id), ["linear_hdr", "indirect_specular"]),
            perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
          };
        }
        const diffs = {};
        for (const vp of vps) {
          for (const [tag, offLeg] of [["gi", "giOff"], ["sssr", "ssrOff"]]) {
            const diffDir = path.join(spDir, `diff_${tag}_${vp.id}`);
            fs.mkdirSync(diffDir, { recursive: true });
            runAuditPython(VISUAL_SCRIPT, [
              "diff-ablation",
              "--on", legs.baseline[vp.id].aov.exrPath,
              "--off", legs[offLeg][vp.id].aov.exrPath,
              "--out", diffDir,
              "--label", `sponza_${tag}_${vp.id}`,
              "--channel", "linear_hdr"
            ]);
            diffs[`${tag}_${vp.id}`] = JSON.parse(fs.readFileSync(path.join(diffDir, "ablation_report.json"), "utf8"));
          }
        }
        supp.sponzaAB = { giReadyAtSec, legs, diffs };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    // 3. Bistro puddle-low under rain-day mood (REAL wet puddles + SSSR ON vs OFF!)
    console.log("[batch3-supp] 3. Bistro puddle-low (mood=rain-day) SSSR ON vs OFF A/B...");
    {
      const biDir = path.join(OUT_ROOT, "bistro-rain-puddle-sssr-ab");
      fs.mkdirSync(biDir, { recursive: true });
      const spec = HERO_SCENES.bistro;
      const puddleVp = spec.viewpoints.find((v) => v.id === "puddle-low");
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-bistro-rain", waitMs: 120_000 });
      let browser = null;
      try {
        const launched = await launchBrowser(960, 540);
        browser = launched.browser;
        const page = launched.page;
        await page.goto(`${vite.url}${spec.path}&mood=rain-day`, { waitUntil: "domcontentloaded", timeout: 90_000 });
        await waitEcpReady(page, 120_000, 4);
        await ecp(page, "visual", "set_ui_visible", { visible: false });
        await ecp(page, "camera", "set", { position: puddleVp.position, target: puddleVp.target });
        await ecp(page, "visual", "wait_settle", { frames: 28, waitVsmClean: true, timeoutMs: 25_000 });
        const sssrSettingsOn = await page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.screenSpaceReflectionsSettings ?? null);
        const onAov = await captureAovPack(page, path.join(biDir, "rain_sssr_on"), ["linear_hdr", "indirect_specular", "roughness_metallic"]);
        const onPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });
        const puddleProbe = await ecp(page, "visual", "inspect_pixel_full", { x: 480, y: 420 }).catch((e) => ({ error: String(e) }));

        await ecp(page, "perf", "set_effects", { sssr: false });
        await ecp(page, "visual", "wait_settle", { frames: 16, waitVsmClean: true, timeoutMs: 20_000 });
        const offAov = await captureAovPack(page, path.join(biDir, "rain_sssr_off"), ["linear_hdr", "indirect_specular"]);
        const offPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });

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
        const diffReport = JSON.parse(fs.readFileSync(path.join(diffDir, "ablation_report.json"), "utf8"));
        supp.bistroRainPuddleSssrAB = { sssrSettingsOn, onAov, onPerf, offAov, offPerf, puddleProbe, diffReport };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    // 4. Module examples quick health check (transparency & sky-weather-showcase)
    console.log("[batch3-supp] 4. Modules quick boot health check (transparency & sky-weather-showcase)...");
    supp.moduleHealth = {};
    for (const mod of [
      { id: "transparency", urlPath: "/modules/transparency/index.html" },
      { id: "sky-weather-showcase", urlPath: "/modules/sky-weather-showcase/index.html" }
    ]) {
      const modDir = path.join(OUT_ROOT, `module-${mod.id}`);
      fs.mkdirSync(modDir, { recursive: true });
      const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch3-mod-${mod.id}`, waitMs: 120_000 });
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
        supp.moduleHealth[mod.id] = { pageErrors, consoleErrors, canvasStats, previewPng: path.join(modDir, "preview.png") };
      } catch (e) {
        supp.moduleHealth[mod.id] = { error: String(e) };
      } finally {
        if (browser) await browser.close().catch(() => {});
        lock.release();
      }
    }

    const outPath = path.join(OUT_ROOT, "batch3-supplement.json");
    fs.writeFileSync(outPath, JSON.stringify(supp, null, 2), "utf8");
    console.log(`[batch3-supp] COMPLETE -> ${outPath}`);
  } finally {
    vite.stop();
  }
}

main().catch((err) => {
  console.error("[batch3-supp] FATAL:", err);
  process.exit(1);
});
