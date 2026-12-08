#!/usr/bin/env node
/**
 * Batch 2 (M05 - M09) Comprehensive Multi-Scene Deep Audit Data Collector.
 *
 * Strictly GPU-serialized on `.local/gpu-lock.json` (GTX 1650 Ti 4 GB safe).
 * Covers:
 *   - M05: Stage 0 White Furnace (13 spheres + grazing rim), gi-lab 5-view G-Buffer vs Cycles, 3-scene Material/ExecutionBin stats
 *   - M06: 3-scene Pre-TAA vs Post-TAA linear HDR/negative/preExposure audit + Sponza 6-stop atrium->arcade->atrium Auto-Exposure curve + Warehouse Exposure curve
 *   - M07: gi-lab direct-only vs Cycles DiffDir+GlossDir + Sponza & Bistro VSM diagnostics & sun_shadow EXR
 *   - M08: gi-lab/alcove PointLight vs Cycles + Warehouse 5-VP local_direct EXR & Bistro alley-depth local lights
 *   - M09: gi-lab 5-view ContactAO_1m2 vs EEngine AO + AO ON/OFF & GI ON/OFF ablations + Sponza ?ao=1 vs ?ao=0 A/B + Warehouse 12-frame slow-pan AO stability
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadPlaywright, runAuditPython } from "./toolchain-paths.mjs";
import { ensureVite, HERO_SCENES } from "./run-audit.mjs";

const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT_ROOT = path.join(REPO_ROOT, ".local", "validation", "deep-audit-2026-12", "raw", "batch2-m05-m09");
const VISUAL_SCRIPT = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");

function runNode(rel, args = [], timeoutMs = 420_000) {
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, rel), ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${rel} exit ${r.status}: ${(r.stderr || r.stdout || "").slice(-1500)}`);
  return r.stdout;
}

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
      if (st && st.ready && st.frameCount >= minFrames && st.hasSurfaceProducts) return st;
    } catch {
      // booting
    }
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

async function readSceneDiagnostics(page) {
  return page.evaluate(() => {
    const b = globalThis.__EENGINE_ECP__;
    const r = b?.renderer;
    const s = b?.scene;
    if (!r) return null;
    const runtime = s ? r.graphics?.render_world?.runtime?.(s) : null;
    const vsm = r.vsmDiagnostics?.() ?? null;
    const aoSettings = r.ambientOcclusionSettings ?? null;
    const sssrSettings = r.screenSpaceReflectionsSettings ?? null;
    const expDiag = r.lastExposureDiagnostic ?? null;
    return {
      frameCount: r.frame_count,
      vsm,
      aoSettings,
      sssrSettings,
      exposure: expDiag,
      materialCount: runtime?.materials?.length ?? null,
      appearancePrograms: runtime?.appearancePrograms?.length ?? null,
      instanceCount: runtime?.instances?.length ?? null
    };
  }).catch(() => null);
}

async function collectHeroSceneBatch2(viteUrl, sceneKey) {
  const spec = HERO_SCENES[sceneKey];
  const scDir = path.join(OUT_ROOT, `scene-${spec.id}`);
  fs.mkdirSync(scDir, { recursive: true });
  console.log(`\n[batch2] === Hero Scene [${spec.id}] (All VPs AOV + Pre/Post-TAA + VSM/Local/AO + Exposure) ===`);

  const out = {
    sceneId: spec.id,
    viewpoints: {},
    exposureTransition: null,
    aoPanStability: null,
    diagnostics: null
  };

  const aovChannels = [
    "linear_hdr",
    "pre_taa_hdr",
    "albedo",
    "normal",
    "roughness_metallic",
    "local_direct",
    "indirect_diffuse",
    "indirect_specular",
    "ao",
    "sun_shadow"
  ];

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch2-${sceneKey}`, waitMs: 120_000 });
  let browser = null;
  try {
    const launched = await launchBrowser(960, 540);
    browser = launched.browser;
    const page = launched.page;
    await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await waitEcpReady(page, 120_000, 4);
    await ecp(page, "visual", "set_ui_visible", { visible: false });
    await ecp(page, "visual", "wait_settle", { frames: spec.settleFrames, waitVsmClean: true, timeoutMs: 30_000 });

    out.diagnostics = await readSceneDiagnostics(page);

    for (const vp of spec.viewpoints) {
      console.log(`[batch2]   [${spec.id}] VP: ${vp.id}...`);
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
      const aovStats = await captureAovPack(page, vpDir, aovChannels);
      const anomalies = await ecp(page, "visual", "scan_anomalies", { fireflyThreshold: 100 });
      const probeCenter = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 });
      const [fu, fv] = vp.floorProbe || [0.5, 0.82];
      const probeFloor = await ecp(page, "visual", "inspect_pixel_full", { u: fu, v: fv });
      const vsmDiag = await page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.vsmDiagnostics?.() ?? null).catch(() => null);
      const expRead = await ecp(page, "arch", "audit_framegraph", {}).then((fg) => fg.exposure ?? null).catch(() => null);
      out.viewpoints[vp.id] = { aovStats, anomalies, probeCenter, probeFloor, vsmDiag, exposure: expRead };
    }

    // M06-3: Sponza 6-stop Auto-Exposure adaptation curve (atrium -> arcade -> atrium)
    if (sceneKey === "sponza") {
      console.log("[batch2]   [sponza] Recording 6-stop Auto-Exposure adaptation curve (atrium -> arcade -> atrium)...");
      const curve = [];
      const atrium = spec.viewpoints[0];
      const arcade = spec.viewpoints[1];
      await ecp(page, "camera", "set", { position: atrium.position, target: atrium.target, fovDegrees: atrium.fovDegrees, cut: true });
      await ecp(page, "visual", "wait_settle", { frames: 40 });
      const sampleExp = async (phase, stepIdx) => {
        const fg = await ecp(page, "arch", "audit_framegraph", {});
        const hdr = await ecp(page, "visual", "capture_aov_float", { channel: "linear_hdr", includeBinary: false });
        curve.push({
          phase,
          step: stepIdx,
          frame: hdr.frameCount,
          preExposure: hdr.preExposure,
          displayExposure: hdr.displayExposure,
          exposure: fg.exposure ?? null,
          hdrLumaMean: hdr.channels?.linear_hdr?.stats?.lumaMean ?? null,
          hdrLumaP95: hdr.channels?.linear_hdr?.stats?.lumaP95 ?? null
        });
      };
      await sampleExp("atrium_settled", 0);
      await ecp(page, "camera", "set", { position: arcade.position, target: arcade.target, fovDegrees: arcade.fovDegrees, cut: true });
      for (let k = 1; k <= 10; k++) {
        await ecp(page, "visual", "wait_settle", { frames: 6 });
        await sampleExp("to_arcade", k);
      }
      await ecp(page, "camera", "set", { position: atrium.position, target: atrium.target, fovDegrees: atrium.fovDegrees, cut: true });
      for (let k = 1; k <= 10; k++) {
        await ecp(page, "visual", "wait_settle", { frames: 6 });
        await sampleExp("back_to_atrium", k);
      }
      out.exposureTransition = curve;
    }

    // M09-4: Warehouse 12-frame slow-pan AO temporal stability check
    if (sceneKey === "warehouse") {
      console.log("[batch2]   [simready-warehouse] Recording 12-frame slow-pan AO motion stability...");
      const aoDir = path.join(scDir, "ao_pan_stability");
      fs.mkdirSync(aoDir, { recursive: true });
      const pan = spec.trajectories.slow_pan;
      await ecp(page, "camera", "set", { position: pan.startPos, target: pan.startTarget, fovDegrees: pan.fovDegrees, cut: true });
      await ecp(page, "visual", "wait_settle", { frames: 12 });
      const aoStatsPerFrame = [];
      for (let i = 0; i < 12; i++) {
        const t = i / 11;
        await ecp(page, "camera", "sweep_step", {
          startPos: pan.startPos, endPos: pan.endPos,
          startTarget: pan.startTarget, endTarget: pan.endTarget, t
        });
        await ecp(page, "visual", "wait_settle", { frames: 2 });
        const fDir = path.join(aoDir, `f${String(i).padStart(2, "0")}`);
        const st = await captureAovPack(page, fDir, ["ao"]);
        aoStatsPerFrame.push({
          frameIdx: i,
          aoMean: st.channels?.ao?.mean ?? null,
          aoP50: st.channels?.ao?.lumaP50 ?? null,
          aoP95: st.channels?.ao?.lumaP95 ?? null
        });
      }
      out.aoPanStability = aoStatsPerFrame;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    lock.release();
  }

  fs.writeFileSync(path.join(scDir, "batch2_scene_report.json"), JSON.stringify(out, null, 2) + "\n", "utf8");
  return out;
}

async function collectSponzaAoAB(viteUrl) {
  console.log("\n[batch2] === M09-3 Sponza AO ON vs OFF Ablation (?ao=1 vs ?ao=0) ===");
  const abDir = path.join(OUT_ROOT, "sponza-ao-ab");
  fs.mkdirSync(abDir, { recursive: true });
  const runs = {};
  for (const aoVal of ["1", "0"]) {
    const tag = aoVal === "1" ? "ao_on" : "ao_off";
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch2-sponza-${tag}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchBrowser(960, 540);
      browser = launched.browser;
      const page = launched.page;
      const url = `${viteUrl}/integrated/sponza/index.html?ecp=1&renderScale=1&exposure=fixed&fixedExposure=5&ao=${aoVal}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000, 4);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      await ecp(page, "visual", "wait_settle", { frames: 45, waitVsmClean: true, timeoutMs: 25_000 });
      runs[tag] = {};
      for (const vp of HERO_SCENES.sponza.viewpoints.slice(0, 2)) {
        await ecp(page, "camera", "set", { position: vp.position, target: vp.target, fovDegrees: vp.fovDegrees, cut: true });
        await ecp(page, "visual", "wait_settle", { frames: 28 });
        const vpDir = path.join(abDir, tag, vp.id);
        const stats = await captureAovPack(page, vpDir, ["linear_hdr", "ao", "indirect_diffuse"]);
        const perf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "daily" });
        runs[tag][vp.id] = { exrPath: path.join(vpDir, "eengine_aov.exr"), stats, gpuP50: perf.gpuCommandMs?.p50 ?? null };
      }
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }
  const diffs = {};
  for (const vpId of ["atrium", "arcade"]) {
    const dDir = path.join(abDir, `diff_${vpId}`);
    runAuditPython(VISUAL_SCRIPT, [
      "diff-ablation",
      "--on", runs.ao_on[vpId].exrPath,
      "--off", runs.ao_off[vpId].exrPath,
      "--channel", "linear_hdr",
      "--label", `sponza_ao_${vpId}`,
      "--out", dDir
    ]);
    diffs[vpId] = JSON.parse(fs.readFileSync(path.join(dDir, `ablation_sponza_ao_${vpId}.json`), "utf8"));
  }
  const summary = { ao_on: runs.ao_on, ao_off: runs.ao_off, diffs };
  fs.writeFileSync(path.join(abDir, "sponza_ao_ab.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  return summary;
}

async function main() {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const packet = {
    schema: "eengine-batch2-m05-m09-v1",
    generatedAt: new Date().toISOString(),
    outRoot: OUT_ROOT
  };

  const vite = await ensureVite(null);
  try {
    // 1. Stage 0 White Furnace (M05)
    console.log("[batch2] Phase 1: Stage 0 White Furnace 13-sphere + grazing oracle...");
    const wfDir = path.join(OUT_ROOT, "stage0-white-furnace");
    runNode("tools/audit/white-furnace-audit.mjs", ["--out", wfDir, "--vite-url", vite.url, "--chrome", DEFAULT_CHROME]);
    packet.whiteFurnace = JSON.parse(fs.readFileSync(path.join(wfDir, "white_furnace_report.json"), "utf8"));

    // 2. Controlled gi-lab ALL 5 views (Cycles 96spp + EEngine full + direct-only + AO/GI/SSSR ablations)
    // Note: this single gi-lab capture ALSO supplies the exact Cycles 96spp EXRs for Batch 3 (M10/M11)!
    console.log("[batch2] Phase 2: gi-lab ALL 5 views (cornell,alcove,specular,pillars,thinwall) Cycles 96spp + direct-only + ablations...");
    const giDir = path.join(OUT_ROOT, "stage2-gi-lab-5views");
    runNode("tools/audit/run-audit.mjs", [
      "--mode", "gi-lab",
      "--views", "cornell,alcove,specular,pillars,thinwall",
      "--samples", "96",
      "--direct-only",
      "--ablations",
      "--vite-url", vite.url,
      "--out", giDir
    ], 600_000);
    packet.giLab5Views = JSON.parse(fs.readFileSync(path.join(giDir, "audit-packet.json"), "utf8")).results.stage2GiLab;

    // 3. Three Hero Scenes (warehouse, sponza, bistro) full multi-VP AOVs + Exposure + VSM + LocalDirect + AO
    packet.scenes = {};
    packet.scenes["simready-warehouse"] = await collectHeroSceneBatch2(vite.url, "warehouse");
    packet.scenes["sponza"] = await collectHeroSceneBatch2(vite.url, "sponza");
    packet.scenes["bistro-texture-compression"] = await collectHeroSceneBatch2(vite.url, "bistro");

    // 4. Sponza AO ON vs OFF Ablation
    packet.sponzaAoAB = await collectSponzaAoAB(vite.url);
  } finally {
    vite.stop();
  }

  const outPath = path.join(OUT_ROOT, "batch2-packet.json");
  fs.writeFileSync(outPath, JSON.stringify(packet, null, 2) + "\n", "utf8");
  console.log(`\n[batch2] COMPLETE -> ${outPath}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
