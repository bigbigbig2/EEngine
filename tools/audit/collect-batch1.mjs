#!/usr/bin/env node
/**
 * Batch 1 (M01 - M04) Comprehensive Multi-Scene Deep Audit Data Collector.
 *
 * Strictly GPU-serialized on `.local/gpu-lock.json` (GTX 1650 Ti 4 GB safe).
 * Covers ALL THREE hero integrated scenes:
 *   1. simready-warehouse
 *   2. sponza
 *   3. bistro-texture-compression
 *
 * Outputs all raw evidence under `.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/`.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadPlaywright, runAuditPython } from "./toolchain-paths.mjs";
import { ensureVite, HERO_SCENES } from "./run-audit.mjs";
import { captureNsightSession } from "./nsight-bridge.mjs";

const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT_ROOT = path.join(REPO_ROOT, ".local", "validation", "deep-audit-2026-12", "raw", "batch1-m01-m04");

function runNode(rel, args = [], timeoutMs = 300_000) {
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

async function waitEcpReady(page, timeoutMs = 120_000, minFrames = 1) {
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
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`waitEcpReady timeout after ${timeoutMs}ms`);
}

async function readRendererDiagnostics(page) {
  return page.evaluate(() => {
    const b = globalThis.__EENGINE_ECP__;
    const r = b?.renderer;
    const s = b?.scene;
    if (!r) return null;
    const tex = r.graphics?.texture_residency_if_created?.evidence?.() ?? null;
    const refEv = s ? (r.sceneRefinementEvidence?.(s) ?? null) : null;
    const giEv = s ? (r.globalIlluminationEvidence?.(s) ?? null) : null;
    const resEv = r.resolutionEvidence?.() ?? null;
    const vsmEv = r.vsmDiagnostics?.() ?? null;
    return {
      frameCount: r.frame_count,
      internalScale: r.internal_resolution_scale,
      resolution: resEv,
      refinement: refEv,
      textureResidency: tex,
      gi: giEv ? {
        worldReady: giEv.worldReady,
        profile: giEv.profile,
        worldBytes: giEv.worldBytes,
        screenBytes: giEv.screenBytes,
        worldSdf: giEv.worldSdf ?? null,
        dynamicCount: giEv.dynamicClassifier?.dynamicCount ?? null,
        clears: giEv.changeCounters?.clears ?? null
      } : null,
      vsm: vsmEv
    };
  }).catch(() => null);
}

async function collectHeroSceneBatch1(viteUrl, sceneKey, soakSec) {
  const spec = HERO_SCENES[sceneKey];
  const scDir = path.join(OUT_ROOT, `scene-${spec.id}`);
  fs.mkdirSync(scDir, { recursive: true });
  const perfettoScript = path.join(REPO_ROOT, "tools", "audit", "perfetto-trace-audit.py");

  console.log(`\n[batch1] === Hero Scene [${spec.id}] (Cold-Start 60s + FrameGraph + Perf + Perfetto + L1/VT Views + ${soakSec}s Soak) ===`);
  const result = {
    sceneId: spec.id,
    urlPath: spec.path,
    coldStartTimeline: [],
    frameGraphHero: null,
    frameGraphAfterSwitch: null,
    perfWork: null,
    perfDaily: null,
    debugViews: {},
    rendererDiagSettled: null,
    perfetto: null,
    vramSoak: null,
    consoleErrors: []
  };

  const tracePath = path.join(scDir, `${sceneKey}_dawn_trace.json`);
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch1-${sceneKey}`, waitMs: 120_000 });
  let browser = null;
  try {
    const launched = await launchBrowser(960, 540);
    browser = launched.browser;
    const page = launched.page;
    page.on("pageerror", (e) => result.consoleErrors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error") result.consoleErrors.push(m.text()); });
    const cdp = await launched.context.newCDPSession(page);

    const t0 = Date.now();
    await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await waitEcpReady(page, 120_000, 1);
    await ecp(page, "visual", "set_ui_visible", { visible: false });

    // 1. Cold-Start 0s -> 60s timeline (captures internal-resize storms, VT convergence, GI worldReady)
    const scheduleSec = [0, 2, 4, 6, 8, 10, 15, 20, 30, 45, 60];
    for (const targetSec of scheduleSec) {
      const waitMs = targetSec * 1000 - (Date.now() - t0);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));
      const st = await ecp(page, "session", "status", {});
      const fg = await ecp(page, "arch", "audit_framegraph", {});
      const vram = await ecp(page, "arch", "vram_snapshot", {});
      const diag = await readRendererDiagnostics(page);
      const giDiff = await ecp(page, "visual", "capture_aov_float", {
        channel: "indirect_diffuse",
        includeBinary: false
      }).catch(() => null);
      const probe = await ecp(page, "visual", "inspect_pixel_full", { u: 0.5, v: 0.5 }).catch(() => null);
      const giOwners = (vram.owners || []).filter((o) => String(o.owner).startsWith("GI/"));
      const vtOwners = (vram.owners || []).filter((o) => /texture|vt|virtual/i.test(String(o.owner)));
      const entry = {
        targetSec,
        elapsedSec,
        frameCount: st.frameCount,
        resolution: diag?.resolution ?? fg.temporal?.resolution ?? null,
        historyResets: (fg.temporal?.entries || []).map((e) => ({
          id: e.id,
          invalidations: e.invalidationCount,
          lastReason: e.lastInvalidationReason
        })),
        historyStorms: fg.historyStorms ?? null,
        liveMiB: vram.liveMiB,
        giTotalMiB: Number(giOwners.reduce((s, o) => s + (o.miB || 0), 0).toFixed(2)),
        vtTotalMiB: Number(vtOwners.reduce((s, o) => s + (o.miB || 0), 0).toFixed(2)),
        giWorldReady: diag?.gi?.worldReady ?? null,
        giDiffuseMean: giDiff?.channels?.indirect_diffuse?.stats?.lumaMean ?? null,
        centerGiValid: probe?.gi?.valid ?? null,
        refinementPhase: diag?.refinement?.phase ?? null,
        vtPending: diag?.textureResidency?.pendingTextureCount ?? null,
        vtComplete: diag?.textureResidency?.virtual?.complete ?? null
      };
      result.coldStartTimeline.push(entry);
      if ([0, 10, 30, 60].includes(targetSec)) {
        await page.screenshot({ path: path.join(scDir, `coldstart_t${String(targetSec).padStart(2, "0")}s.png`) });
      }
      console.log(
        `[batch1]   [${spec.id}] t=${elapsedSec}s f=${st.frameCount} live=${vram.liveMiB}MiB giReady=${entry.giWorldReady} giDiff=${entry.giDiffuseMean} resets=${JSON.stringify(entry.historyResets.map(x => `${x.id}:${x.invalidations}`))}`
      );
    }

    // 2. Settled FrameGraph, Renderer Diagnostics & GPU Work Timestamps
    result.frameGraphHero = await ecp(page, "arch", "audit_framegraph", {});
    result.rendererDiagSettled = await readRendererDiagnostics(page);
    result.perfWork = await ecp(page, "perf", "capture", { frames: 24, warmup: 8, profile: "work" }).catch(
      () => ecp(page, "perf", "capture", { frames: 24, warmup: 8, profile: "daily" })
    );
    result.perfDaily = await ecp(page, "perf", "capture", { frames: 24, warmup: 6, profile: "daily" });

    // 3. L1 Geometry & VT Debug Views (raster-classification, meshlet-id, lod-cluster-level, vt-fallback, vt-actual-mip)
    const supportedViews = await ecp(page, "visual", "list_debug_views", {});
    const targetViews = ["none", "raster-classification", "meshlet-id", "lod-cluster-level", "vt-fallback", "vt-actual-mip", "vt-wanted-mip"];
    const dvDir = path.join(scDir, "debug-views");
    fs.mkdirSync(dvDir, { recursive: true });
    for (const v of targetViews) {
      const info = (supportedViews.views || []).find((x) => x.view === v);
      if (v !== "none" && info?.status !== "supported") {
        result.debugViews[v] = { supported: false, status: info?.status ?? "unknown", reason: info?.reason ?? "" };
        continue;
      }
      await ecp(page, "visual", "set_debug_view", { view: v });
      await ecp(page, "visual", "wait_settle", { frames: 12 });
      const pngPath = path.join(dvDir, `${v}.png`);
      await page.screenshot({ path: pngPath });
      result.debugViews[v] = { supported: true, pngPath };
    }
    await ecp(page, "visual", "set_debug_view", { view: "none" });
    await ecp(page, "visual", "wait_settle", { frames: 8 });

    // 4. Chrome CDP Perfetto Dawn/V8 Trace across viewpoint switches + active rendering
    const traceChunks = [];
    let traceResolve;
    const traceDone = new Promise((r) => { traceResolve = r; });
    cdp.on("Tracing.dataCollected", (ev) => { if (Array.isArray(ev.value)) traceChunks.push(...ev.value); });
    cdp.on("Tracing.tracingComplete", () => traceResolve());
    await cdp.send("Tracing.start", {
      categories: "disabled-by-default-gpu.dawn,gpu,v8,toplevel,latency,devtools.timeline",
      transferMode: "ReportEvents"
    });

    for (const vp of spec.viewpoints) {
      if (!vp.useInitialCamera) {
        await ecp(page, "camera", "set", {
          position: vp.position,
          target: vp.target,
          ...(vp.fovDegrees ? { fovDegrees: vp.fovDegrees } : {}),
          cut: true
        });
      }
      await ecp(page, "visual", "wait_settle", { frames: 24 });
    }
    result.frameGraphAfterSwitch = await ecp(page, "arch", "audit_framegraph", {});

    await cdp.send("Tracing.end");
    await Promise.race([traceDone, new Promise((r) => setTimeout(r, 15_000))]);
    fs.writeFileSync(tracePath, JSON.stringify({ traceEvents: traceChunks }), "utf8");

    // 5. Multi-zone Roam + Debug-View Toggle VRAM Soak
    console.log(`[batch1]   [${spec.id}] Running ${soakSec}s multi-zone VRAM soak...`);
    const soakStart = Date.now();
    const soakTimeline = [];
    let step = 0;
    const toggleViews = ["none", "base-color", "shading-normal", "vt-fallback", "none"];
    while ((Date.now() - soakStart) / 1000 < soakSec) {
      const vp = spec.viewpoints[step % spec.viewpoints.length];
      if (!vp.useInitialCamera) {
        await ecp(page, "camera", "set", { position: vp.position, target: vp.target, cut: true });
      }
      if (step % 3 === 2) {
        const dv = toggleViews[Math.floor(step / 3) % toggleViews.length];
        await ecp(page, "visual", "set_debug_view", { view: dv }).catch(() => {});
      }
      await ecp(page, "visual", "wait_settle", { frames: 16 });
      const snap = await ecp(page, "arch", "vram_snapshot", {});
      soakTimeline.push({
        step,
        elapsedSec: Number(((Date.now() - soakStart) / 1000).toFixed(1)),
        viewpoint: vp.id,
        liveMiB: snap.liveMiB,
        peakMiB: snap.peakMiB,
        owners: snap.owners
      });
      step++;
      await new Promise((r) => setTimeout(r, 3500));
    }
    await ecp(page, "visual", "set_debug_view", { view: "none" }).catch(() => {});
    const startMiB = soakTimeline[0]?.liveMiB ?? 0;
    const endMiB = soakTimeline.at(-1)?.liveMiB ?? 0;
    const mins = Math.max(0.25, (soakTimeline.at(-1)?.elapsedSec ?? soakSec) / 60);
    const firstMap = new Map((soakTimeline[0]?.owners || []).map((o) => [o.owner, o.bytes]));
    const ownerDeltas = (soakTimeline.at(-1)?.owners || [])
      .map((o) => ({
        owner: o.owner,
        startMiB: Number(((firstMap.get(o.owner) || 0) / 1048576).toFixed(3)),
        endMiB: o.miB,
        deltaMiB: Number(((o.bytes - (firstMap.get(o.owner) || 0)) / 1048576).toFixed(3))
      }))
      .filter((x) => Math.abs(x.deltaMiB) >= 0.05)
      .sort((a, b) => b.deltaMiB - a.deltaMiB);
    result.vramSoak = {
      soakSec,
      samples: soakTimeline.length,
      startMiB,
      endMiB,
      deltaMiB: Number((endMiB - startMiB).toFixed(3)),
      driftMiBPerMin: Number(((endMiB - startMiB) / mins).toFixed(3)),
      topOwnerDeltas: ownerDeltas.slice(0, 15),
      timelineBrief: soakTimeline.map((x) => ({
        step: x.step,
        elapsedSec: x.elapsedSec,
        viewpoint: x.viewpoint,
        liveMiB: x.liveMiB
      }))
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    lock.release();
  }

  // Analyze Perfetto Dawn/V8 trace (CPU)
  const traceReportPath = path.join(scDir, "perfetto_dawn_report.json");
  runAuditPython(perfettoScript, ["--trace", tracePath, "--out", traceReportPath]);
  result.perfetto = JSON.parse(fs.readFileSync(traceReportPath, "utf8"));
  try {
    if (fs.statSync(tracePath).size > 80 * 1024 * 1024) fs.rmSync(tracePath, { force: true });
  } catch { /* ignore */ }

  // Analyze raster-classification & vt-fallback debug view pixel distributions via Python (CPU)
  const pyCode = `
import json, os, numpy as np
from PIL import Image
dv_dir = ${JSON.stringify(path.join(scDir, "debug-views"))}
out = {}
for name in ["raster-classification", "vt-fallback", "vt-actual-mip", "vt-wanted-mip"]:
    p = os.path.join(dv_dir, name + ".png")
    if not os.path.isfile(p): continue
    arr = np.asarray(Image.open(p).convert("RGB"), dtype=np.uint8)
    tot = float(arr.shape[0] * arr.shape[1])
    if name == "raster-classification":
        # Count distinct dominant color buckets (black=bg, green/cyan/red/orange/blue classes)
        r, g, b = arr[:,:,0], arr[:,:,1], arr[:,:,2]
        bg = (r < 12) & (g < 12) & (b < 12)
        red_dom = (~bg) & (r > g + 30) & (r > b + 30)
        green_dom = (~bg) & (g > r + 30) & (g > b + 30)
        blue_dom = (~bg) & (b > r + 30) & (b > g + 30)
        other = (~bg) & (~red_dom) & (~green_dom) & (~blue_dom)
        out[name] = {
            "bgPct": round(float(bg.sum()/tot*100), 2),
            "redDominantPct": round(float(red_dom.sum()/tot*100), 2),
            "greenDominantPct": round(float(green_dom.sum()/tot*100), 2),
            "blueDominantPct": round(float(blue_dom.sum()/tot*100), 2),
            "otherNonBgPct": round(float(other.sum()/tot*100), 2),
            "meanRgb": [round(float(arr[:,:,i].mean()), 2) for i in range(3)]
        }
    elif name == "vt-fallback":
        r, g, b = arr[:,:,0], arr[:,:,1], arr[:,:,2]
        # Bright magenta/red/yellow warning pixels vs dark/green resident pixels
        non_black = (r > 10) | (g > 10) | (b > 10)
        red_high = (r > 180) & (g < 90)
        yellow_high = (r > 180) & (g > 150) & (b < 90)
        green_high = (g > 150) & (r < 100)
        out[name] = {
            "nonBlackPct": round(float(non_black.sum()/tot*100), 2),
            "redAlertPct": round(float(red_high.sum()/tot*100), 2),
            "yellowWarnPct": round(float(yellow_high.sum()/tot*100), 2),
            "greenOkPct": round(float(green_high.sum()/tot*100), 2),
            "meanRgb": [round(float(arr[:,:,i].mean()), 2) for i in range(3)]
        }
    else:
        out[name] = {
            "meanRgb": [round(float(arr[:,:,i].mean()), 2) for i in range(3)],
            "p50Rgb": [round(float(np.percentile(arr[:,:,i], 50)), 2) for i in range(3)],
            "p95Rgb": [round(float(np.percentile(arr[:,:,i], 95)), 2) for i in range(3)]
        }
print(json.dumps(out))
`;
  const tmpPy = path.join(scDir, "_analyze_dv.py");
  fs.writeFileSync(tmpPy, pyCode, "utf8");
  const dvStatsRaw = runAuditPython(tmpPy, []);
  fs.rmSync(tmpPy, { force: true });
  try {
    result.debugViewStats = JSON.parse(dvStatsRaw.trim());
  } catch {
    result.debugViewStats = { raw: dvStatsRaw };
  }

  fs.writeFileSync(path.join(scDir, "batch1_scene_report.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  return result;
}

async function collectSponzaHzbAB(viteUrl) {
  console.log("\n[batch1] === M03-4 Sponza HZB Occlusion Culling A/B (hzb=1 vs hzb=0) ===");
  const abDir = path.join(OUT_ROOT, "sponza-hzb-ab");
  fs.mkdirSync(abDir, { recursive: true });
  const visualScript = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");
  const out = {};

  for (const hzbVal of ["1", "0"]) {
    const tag = hzbVal === "1" ? "hzb_on" : "hzb_off";
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch1-sponza-${tag}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchBrowser(960, 540);
      browser = launched.browser;
      const page = launched.page;
      const url = `${viteUrl}/integrated/sponza/index.html?ecp=1&renderScale=1&exposure=fixed&fixedExposure=5&hzb=${hzbVal}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000, 4);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      await ecp(page, "visual", "wait_settle", { frames: 45, waitVsmClean: true, timeoutMs: 25_000 });

      const vps = {};
      for (const vp of HERO_SCENES.sponza.viewpoints.slice(0, 2)) {
        await ecp(page, "camera", "set", { position: vp.position, target: vp.target, fovDegrees: vp.fovDegrees, cut: true });
        await ecp(page, "visual", "wait_settle", { frames: 28 });
        const perf = await ecp(page, "perf", "capture", { frames: 20, warmup: 6, profile: "work" }).catch(
          () => ecp(page, "perf", "capture", { frames: 20, warmup: 6, profile: "daily" })
        );
        const vpDir = path.join(abDir, tag, vp.id);
        fs.mkdirSync(vpDir, { recursive: true });
        const res = await ecp(page, "visual", "capture_aov_float", { channel: "linear_hdr" });
        const rawPath = path.join(vpDir, "eengine_aov_raw.json");
        fs.writeFileSync(rawPath, JSON.stringify({ protocol: "ecp-aov-v2", channels: { linear_hdr: res.channels.linear_hdr } }), "utf8");
        runAuditPython(visualScript, ["pack-exr", "--input", rawPath, "--out", vpDir]);
        fs.rmSync(rawPath, { force: true });
        vps[vp.id] = { perf, exrPath: path.join(vpDir, "eengine_aov.exr") };
      }
      out[tag] = vps;
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // Diff HZB ON vs OFF linear HDR per viewpoint
  const diffs = {};
  for (const vpId of ["atrium", "arcade"]) {
    const diffDir = path.join(abDir, `diff_${vpId}`);
    runAuditPython(visualScript, [
      "diff-ablation",
      "--on", out.hzb_on[vpId].exrPath,
      "--off", out.hzb_off[vpId].exrPath,
      "--channel", "linear_hdr",
      "--label", `hzb_${vpId}`,
      "--out", diffDir
    ]);
    diffs[vpId] = JSON.parse(fs.readFileSync(path.join(diffDir, `ablation_hzb_${vpId}.json`), "utf8"));
  }

  const summary = { hzb_on: out.hzb_on, hzb_off: out.hzb_off, diffs };
  fs.writeFileSync(path.join(abDir, "sponza_hzb_ab.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  return summary;
}

async function collectNsightAll3Scenes(viteUrl) {
  console.log("\n[batch1] === M03-1 Real GTX 1650 Ti NVIDIA Nsight Graphics .ngfx-gputrace on ALL 3 Hero Scenes ===");
  const nsRoot = path.join(OUT_ROOT, "nsight-traces");
  fs.mkdirSync(nsRoot, { recursive: true });
  const results = {};

  for (const [key, settleSec] of [["warehouse", 16], ["sponza", 12], ["bistro", 16]]) {
    const spec = HERO_SCENES[key];
    const dir = path.join(nsRoot, spec.id);
    console.log(`[batch1]   Nsight GPU Trace: ${spec.id} (settleSec=${settleSec})...`);
    try {
      const { receipt } = await captureNsightSession({
        activity: "trace",
        targetUrl: `${viteUrl}${spec.path}`,
        outDir: dir,
        settleSec,
        frames: 2,
        width: 960,
        height: 540,
        chromeExe: DEFAULT_CHROME,
        label: `b1_${key}`
      });
      // Extract clean metric map from nsight_artifact_analysis.json
      const analysis = JSON.parse(fs.readFileSync(receipt.analysisPath, "utf8"));
      const metricRows = analysis.queries?.metrics?.rows || [];
      const metricsMap = {};
      for (const row of metricRows) {
        if (Array.isArray(row) && row.length >= 4) {
          metricsMap[String(row[2])] = { value: row[3], unit: row[4] || "" };
        }
      }
      results[spec.id] = {
        ok: true,
        traceFiles: receipt.copiedFiles,
        entityCounts: analysis.description?.entityCounts ?? null,
        traceDurationNs: analysis.description?.metadata?.trace_info?.trace_time_range?.duration_ns ?? null,
        metricCount: metricRows.length,
        metrics: metricsMap
      };
    } catch (err) {
      results[spec.id] = { ok: false, error: String(err?.message || err) };
    }
  }

  fs.writeFileSync(path.join(nsRoot, "nsight_3scenes_summary.json"), JSON.stringify(results, null, 2) + "\n", "utf8");
  return results;
}

async function main() {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const packet = {
    schema: "eengine-batch1-m01-m04-v1",
    generatedAt: new Date().toISOString(),
    outRoot: OUT_ROOT
  };

  // Phase 1: Fresh CPU 49/49 Shader ISA + Static Architecture Audit
  console.log("[batch1] Phase 1: CPU 49/49 Shader ISA + dependency-cruiser + knip...");
  const isaDir = path.join(OUT_ROOT, "shader-isa-49");
  const archDir = path.join(OUT_ROOT, "arch-audit");
  runNode("tools/audit/shader-isa-audit.mjs", ["--out", isaDir]);
  runNode("tools/audit/arch-audit.mjs", ["--out", archDir]);
  packet.shaderIsa = JSON.parse(fs.readFileSync(path.join(isaDir, "shader-isa-report.json"), "utf8"));
  packet.archAudit = JSON.parse(fs.readFileSync(path.join(archDir, "arch-audit-report.json"), "utf8"));

  // Phase 2: All GPU phases strictly serialized under a single Vite server
  const vite = await ensureVite(null);
  try {
    packet.scenes = {};
    packet.scenes["simready-warehouse"] = await collectHeroSceneBatch1(vite.url, "warehouse", 90);
    packet.scenes["sponza"] = await collectHeroSceneBatch1(vite.url, "sponza", 45);
    packet.scenes["bistro-texture-compression"] = await collectHeroSceneBatch1(vite.url, "bistro", 45);
    packet.sponzaHzbAB = await collectSponzaHzbAB(vite.url);
    packet.nsightTraces = await collectNsightAll3Scenes(vite.url);
  } finally {
    vite.stop();
  }

  const outPath = path.join(OUT_ROOT, "batch1-packet.json");
  fs.writeFileSync(outPath, JSON.stringify(packet, null, 2) + "\n", "utf8");
  console.log(`\n[batch1] COMPLETE -> ${outPath}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
