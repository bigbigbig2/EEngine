#!/usr/bin/env node
/**
 * Batch 3 (M10 - M12) Comprehensive Multi-Scene Deep Audit Data Collector.
 *
 * Strictly GPU-serialized on `.local/gpu-lock.json` (GTX 1650 Ti 4 GB safe).
 * Reuses Batch 2's 5-view gi-lab Cycles 96 spp EXRs (zero redundant Blender renders!).
 *
 * Covers:
 *   - Phase 1 (M10/M11 CPU EXR Forensics):
 *       * gi-lab/specular 5-step roughness ramp (Metal & Dielectric) EEngine vs Cycles GlossInd*GlossCol
 *       * gi-lab 5 views regional GI indirect_diffuse breakdown (ceiling / floor / walls) vs Cycles DiffInd*DiffCol
 *   - Phase 2 (M10/M11/M12 Warehouse Deep Probe):
 *       * Extended 0s->90s GI convergence timeline (catching exact giWorldReady moment or permanent stall)
 *       * SSSR debug views (hit-miss, history-confidence, reprojection-reason) + epoxy floor inspect_pixel_full
 *       * hall-overview temporal ON vs OFF isolation (proving 16,120 firefly & negative provenance)
 *   - Phase 3 (M10/M11 Sponza & Bistro Live A/B):
 *       * Sponza (wait giWorldReady): GI ON vs OFF & SSSR ON vs OFF (atrium + arcade) + perfWork GPU timings
 *       * Bistro puddle-low: default (sssr=false) vs forced sssr=true A/B + perfWork GPU timings
 *   - Phase 4 (M12 Full 3 Hero Scenes x 4 Trajectories Temporal Suite):
 *       * simready-warehouse, sponza, bistro-texture-compression x (static_lock, slow_pan, corridor_sprint, whip_180)
 *       * Real CUDA ColorVideoVDP (JOD) + Motion-Warp Residual + Top-5 1:1 temporal microscopes
 *   - Phase 5 (M12-3/4 Transparency & Atmosphere Module Health Check):
 *       * examples/modules/transparency/ & examples/modules/sky-weather-showcase/
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadPlaywright, runAuditPython } from "./toolchain-paths.mjs";
import { ensureVite, HERO_SCENES } from "./run-audit.mjs";

const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT_ROOT = path.join(REPO_ROOT, ".local", "validation", "deep-audit-2026-12", "raw", "batch3-m10-m12");
const BATCH2_ROOT = path.join(REPO_ROOT, ".local", "validation", "deep-audit-2026-12", "raw", "batch2-m05-m09");
const VISUAL_SCRIPT = path.join(REPO_ROOT, "tools", "audit", "visual-audit.py");

function runNode(rel, args = [], timeoutMs = 480_000) {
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
      if (st && st.ready && st.frameCount >= minFrames) return st;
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

async function readGiStatus(page) {
  return page.evaluate(() => {
    const b = globalThis.__EENGINE_ECP__;
    const r = b?.renderer;
    if (!r) return null;
    const gi = r.giDiagnostics?.() ?? r.globalIlluminationDiagnostics?.() ?? null;
    const status = r.devtools?.captureStatus?.() ?? null;
    const fg = r.lastFrameGraphSnapshot ?? null;
    const res = r.graphics?.resourceRegistryStats?.() ?? null;
    return {
      frameCount: r.frame_count ?? null,
      giWorldReady: r.giWorldReady ?? gi?.worldReady ?? gi?.ready ?? null,
      giSettings: r.globalIlluminationSettings ?? null,
      sssrSettings: r.screenSpaceReflectionsSettings ?? null,
      giDiag: gi ? JSON.parse(JSON.stringify(gi, (_k, v) => (typeof v === "bigint" ? Number(v) : v))) : null,
      liveBytes: res?.liveBytes ?? null,
      statusOk: Boolean(status || fg)
    };
  });
}

async function readDebugViewStats(page, mode, outPng) {
  await ecp(page, "visual", "set_debug_view", { mode });
  await ecp(page, "visual", "wait_settle", { frames: 6, timeoutMs: 12_000 });
  const shot = await page.screenshot({ path: outPng });
  void shot;
  const stats = await page.evaluate(async () => {
    const c = document.querySelector("canvas");
    if (!c) return null;
    const bmp = await createImageBitmap(c);
    const off = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = off.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let rSum = 0, gSum = 0, bSum = 0, nz = 0;
    const n = bmp.width * bmp.height;
    for (let i = 0; i < img.length; i += 4) {
      const r = img[i], g = img[i + 1], b = img[i + 2];
      rSum += r; gSum += g; bSum += b;
      if (r + g + b > 3) nz++;
    }
    bmp.close();
    return {
      width: bmp.width,
      height: bmp.height,
      meanRgb255: [+(rSum / n).toFixed(2), +(gSum / n).toFixed(2), +(bSum / n).toFixed(2)],
      nonZeroPct: +((100 * nz) / n).toFixed(2)
    };
  });
  return stats;
}

// ── Phase 1: Pure Python EXR Deep Analysis of Batch 2 gi-lab 5 views ─────────

function runPhase1GiLabExrAnalysis() {
  console.log("[batch3] Phase 1: M10/M11 gi-lab 5-view regional GI + specular 5-step roughness curve (reusing Batch 2 EXRs)...");
  const scriptPath = path.join(OUT_ROOT, "phase1_gilab_exr.py");
  const outJson = path.join(OUT_ROOT, "phase1_gilab_deep.json");
  const pyCode = `
import os, sys, json, io, OpenEXR, Imath, numpy as np

b2_pkt = json.load(open(sys.argv[1], "r", encoding="utf-8"))
out_path = sys.argv[2]

def load_exr_channels(path):
    with open(path, "rb") as fp:
        raw = fp.read()
    # Handle multipart EXR (Cycles 5.3) via OpenEXR.File if available, else InputFile
    ch_map = {}
    try:
        import OpenEXR as exr_mod
        if hasattr(exr_mod, "File"):
            with exr_mod.File(path) as f:
                for part in f.parts:
                    for cname, arr in part.channels.items():
                        ch_map[f"{part.name()}.{cname}" if part.name() else cname] = np.asarray(arr.pixels, dtype=np.float32)
            if ch_map:
                return ch_map
    except Exception:
        pass
    f = OpenEXR.InputFile(io.BytesIO(raw))
    dw = f.header()["dataWindow"]
    W, H = dw.max.x - dw.min.x + 1, dw.max.y - dw.min.y + 1
    pt = Imath.PixelType(Imath.PixelType.FLOAT)
    for k in f.header()["channels"].keys():
        ch_map[k] = np.frombuffer(f.channel(k, pt), dtype=np.float32).reshape(H, W)
    return ch_map

def get_rgb(ch_map, name_hints):
    # OpenEXR.File may store (H,W,3/4) packed RGB arrays or separate .R/.G/.B channels
    for hint in name_hints:
        for k, v in ch_map.items():
            if hint.lower() in k.lower():
                if v.ndim == 3 and v.shape[-1] >= 3:
                    return v[..., :3]
        for cset in [("R","G","B"), ("r","g","b"), ("X","Y","Z")]:
            for k in ch_map.keys():
                if hint.lower() in k.lower() and k.endswith("." + cset[0]):
                    pref = k[:-2]
                    if all(f"{pref}.{c}" in ch_map for c in cset):
                        return np.stack([ch_map[f"{pref}.{c}"] for c in cset], axis=-1)
    return None

def luma(rgb):
    return 0.2126*rgb[...,0] + 0.7152*rgb[...,1] + 0.0722*rgb[...,2]

result = {"regionalGI": {}, "specularRoughnessCurve": {}}
views = b2_pkt.get("giLab5Views", {}).get("views", {})

# 1) Regional GI indirect_diffuse breakdown (ceiling / floor / walls) across all 5 views
for vname, vdata in views.items():
    fc = vdata.get("flipCompare", {})
    ee_p = fc.get("testExr")
    cy_p = fc.get("refExr")
    if not ee_p or not cy_p or not os.path.exists(ee_p) or not os.path.exists(cy_p):
        continue
    ee_ch = load_exr_channels(ee_p)
    cy_ch = load_exr_channels(cy_p)
    ee_gi = get_rgb(ee_ch, ["indirect_diffuse"])
    ee_sp = get_rgb(ee_ch, ["indirect_specular"])
    ee_n  = get_rgb(ee_ch, ["normal"])
    ee_hdr = get_rgb(ee_ch, ["linear_hdr"])
    ee_rm = get_rgb(ee_ch, ["roughness_metallic"])
    cy_di = get_rgb(cy_ch, ["DiffInd"])
    cy_dc = get_rgb(cy_ch, ["DiffCol"])
    cy_gi_ref = (cy_di * cy_dc) if (cy_di is not None and cy_dc is not None) else None
    cy_si = get_rgb(cy_ch, ["GlossInd"])
    cy_sc = get_rgb(cy_ch, ["GlossCol"])
    cy_sp_ref = (cy_si * cy_sc) if (cy_si is not None and cy_sc is not None) else None
    cy_comb = get_rgb(cy_ch, ["Combined"])

    if ee_gi is not None and cy_gi_ref is not None and ee_n is not None:
        # EEngine normal is world-space [-1,1] or [0,1]? Detect via min
        n_world = ee_n * 2.0 - 1.0 if ee_n.min() >= -0.05 else ee_n
        ny = n_world[..., 1]
        ee_l = luma(ee_gi)
        cy_l = luma(cy_gi_ref)
        zones = {
            "all": np.ones_like(ny, dtype=bool),
            "ceiling_Ny_lt_-0.7": ny < -0.7,
            "floor_Ny_gt_0.7": ny > 0.7,
            "walls_absNy_lt_0.3": np.abs(ny) < 0.3,
        }
        zstats = {}
        for zk, zm in zones.items():
            cnt = int(zm.sum())
            if cnt < 50:
                continue
            em = float(ee_l[zm].mean())
            cm = float(cy_l[zm].mean())
            zstats[zk] = {
                "pixels": cnt,
                "pct": round(100.0 * cnt / ny.size, 2),
                "eeMeanLuma": round(em, 5),
                "cycMeanLuma": round(cm, 5),
                "energyRatio": round(em / max(cm, 1e-6), 3),
                "eeMeanRgb": [round(float(x), 5) for x in ee_gi[zm].mean(axis=0)],
                "cycMeanRgb": [round(float(x), 5) for x in cy_gi_ref[zm].mean(axis=0)]
            }
        result["regionalGI"][vname] = zstats

    # 2) On specular view: exact 5-step roughness curve (Metal & Dielectric)
    if vname == "specular" and ee_rm is not None and ee_sp is not None and cy_sp_ref is not None:
        # EEngine roughness_metallic channel: R = roughness, G = metallic (verify range)
        rough = ee_rm[..., 0]
        metal = ee_rm[..., 1]
        ee_sp_l = luma(ee_sp)
        cy_sp_l = luma(cy_sp_ref)
        ee_tot_l = luma(ee_hdr) if ee_hdr is not None else None
        cy_tot_l = luma(cy_comb) if cy_comb is not None else None
        ee_gi_l = luma(ee_gi) if ee_gi is not None else None
        cy_gi_l = luma(cy_gi_ref) if cy_gi_ref is not None else None

        buckets = [
            ("r0.05", 0.01, 0.14),
            ("r0.25", 0.15, 0.36),
            ("r0.50", 0.37, 0.62),
            ("r0.75", 0.63, 0.85),
            ("r0.95", 0.86, 1.01),
        ]
        curve = {"metal": {}, "dielectric": {}, "rmChannelSummary": {
            "rMin": round(float(rough.min()), 4), "rMax": round(float(rough.max()), 4),
            "mMin": round(float(metal.min()), 4), "mMax": round(float(metal.max()), 4),
            "metalPxPct": round(100.0 * float((metal > 0.8).mean()), 2)
        }}
        for kind, mmask in [("metal", metal > 0.8), ("dielectric", metal < 0.2)]:
            for bname, rlo, rhi in buckets:
                bm = mmask & (rough >= rlo) & (rough < rhi)
                cnt = int(bm.sum())
                if cnt < 20:
                    continue
                es = float(ee_sp_l[bm].mean())
                cs = float(cy_sp_l[bm].mean())
                entry = {
                    "pixels": cnt,
                    "roughMean": round(float(rough[bm].mean()), 3),
                    "eeSpecLuma": round(es, 5),
                    "cycSpecLuma": round(cs, 5),
                    "specRatio": round(es / max(cs, 1e-6), 3),
                    "eeSpecP95": round(float(np.percentile(ee_sp_l[bm], 95)), 5),
                    "cycSpecP95": round(float(np.percentile(cy_sp_l[bm], 95)), 5),
                    "eeSpecZeroPct": round(100.0 * float((ee_sp_l[bm] < 1e-4).mean()), 2),
                }
                if ee_tot_l is not None and cy_tot_l is not None:
                    et = float(ee_tot_l[bm].mean())
                    ct = float(cy_tot_l[bm].mean())
                    entry["eeCombinedLuma"] = round(et, 5)
                    entry["cycCombinedLuma"] = round(ct, 5)
                    entry["combinedRatio"] = round(et / max(ct, 1e-6), 3)
                if ee_gi_l is not None and cy_gi_l is not None:
                    entry["eeGiDiffLuma"] = round(float(ee_gi_l[bm].mean()), 5)
                    entry["cycGiDiffLuma"] = round(float(cy_gi_l[bm].mean()), 5)
                curve[kind][bname] = entry
        result["specularRoughnessCurve"] = curve

with open(out_path, "w", encoding="utf-8") as fp:
    json.dump(result, fp, indent=2)
print("Phase 1 wrote", out_path)
`;
  fs.writeFileSync(scriptPath, pyCode, "utf8");
  runAuditPython(scriptPath, [path.join(BATCH2_ROOT, "batch2-packet.json"), outJson]);
  return JSON.parse(fs.readFileSync(outJson, "utf8"));
}

// ── Phase 2: Warehouse 90s GI Convergence + SSSR Probes + TAA ON/OFF ─────────

async function runPhase2WarehouseDeep(viteUrl) {
  console.log("\n[batch3] Phase 2: simready-warehouse 0s->95s GI convergence + SSSR debug views + hall-overview TAA ON/OFF...");
  const whDir = path.join(OUT_ROOT, "warehouse-deep");
  fs.mkdirSync(whDir, { recursive: true });
  const spec = HERO_SCENES.warehouse;

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-warehouse-deep", waitMs: 120_000 });
  let browser = null;
  try {
    const launched = await launchBrowser(960, 540);
    browser = launched.browser;
    const page = launched.page;
    const consoleErrors = [];
    page.on("pageerror", (e) => consoleErrors.push(String(e)));

    const t0 = Date.now();
    await page.goto(`${viteUrl}${spec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await waitEcpReady(page, 120_000, 2);
    await ecp(page, "visual", "set_ui_visible", { visible: false });

    // Poll GI convergence up to 95s from page load
    const giTimeline = [];
    let giBecameReadyAtSec = null;
    while ((Date.now() - t0) / 1000 < 95) {
      const elapsedSec = +((Date.now() - t0) / 1000).toFixed(1);
      const st = await readGiStatus(page);
      let giLuma = null;
      if (giTimeline.length === 0 || elapsedSec >= 45 || st?.giWorldReady) {
        try {
          const cap = await ecp(page, "visual", "capture_aov_float", { channel: "indirect_diffuse" });
          const c = cap?.channels?.indirect_diffuse;
          giLuma = c ? { width: c.width, height: c.height, hasData: Boolean(c.dataBase64 || c.f16Base64) } : null;
        } catch {
          giLuma = null;
        }
      }
      giTimeline.push({
        elapsedSec,
        frameCount: st?.frameCount,
        giWorldReady: st?.giWorldReady,
        liveMiB: st?.liveBytes ? +(st.liveBytes / (1024 * 1024)).toFixed(1) : null,
        giDiag: st?.giDiag ?? null,
        hasGiAov: Boolean(giLuma?.hasData)
      });
      console.log(`[batch3]   [warehouse GI poll] t=${elapsedSec}s frame=${st?.frameCount} giWorldReady=${st?.giWorldReady}`);
      if (st?.giWorldReady === true) {
        giBecameReadyAtSec = elapsedSec;
        break;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }

    // Capture full AOV at interior-hero after 95s wait (checking whether indirect_diffuse is now non-zero!)
    const heroStats95s = await captureAovPack(page, path.join(whDir, "hero-after-95s"), [
      "linear_hdr", "pre_taa_hdr", "indirect_diffuse", "indirect_specular", "ao", "roughness_metallic"
    ]);
    const probeFloor = await ecp(page, "visual", "inspect_pixel_full", { x: 480, y: 450 }).catch((e) => ({ error: String(e) }));
    const probeRack = await ecp(page, "visual", "inspect_pixel_full", { x: 480, y: 270 }).catch((e) => ({ error: String(e) }));

    // SSSR debug views on epoxy floor
    const sssrDebugViews = {};
    for (const mode of [
      "screen-space-reflection-hit-miss",
      "screen-space-reflection-history-confidence",
      "screen-space-reflection-reprojection-reason"
    ]) {
      try {
        sssrDebugViews[mode] = await readDebugViewStats(page, mode, path.join(whDir, `debug_${mode}.png`));
      } catch (e) {
        sssrDebugViews[mode] = { error: String(e) };
      }
    }
    await ecp(page, "visual", "set_debug_view", { mode: "none" });
    await ecp(page, "visual", "wait_settle", { frames: 6, timeoutMs: 12_000 });

    // hall-overview TAA ON vs OFF isolation (proving 16,120 firefly & negative provenance)
    const hallVp = spec.viewpoints.find((v) => v.name === "hall-overview");
    await ecp(page, "camera", "set_pose", { position: hallVp.position, target: hallVp.target });
    await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
    const hallTaaOn = await captureAovPack(page, path.join(whDir, "hall-taa-on"), ["pre_taa_hdr", "linear_hdr"]);
    const hallTaaOnAnom = await ecp(page, "visual", "scan_anomalies", { channel: "linear_hdr", fireflyThreshold: 100 });

    await ecp(page, "perf", "set_effects", { temporal: false });
    await ecp(page, "visual", "wait_settle", { frames: 16, waitVsmClean: true, timeoutMs: 20_000 });
    const hallTaaOff = await captureAovPack(page, path.join(whDir, "hall-taa-off"), ["pre_taa_hdr", "linear_hdr"]);
    const hallTaaOffAnom = await ecp(page, "visual", "scan_anomalies", { channel: "linear_hdr", fireflyThreshold: 100 });

    return {
      giBecameReadyAtSec,
      giTimeline,
      heroStats95s,
      probeFloor,
      probeRack,
      sssrDebugViews,
      hallTaaIsolation: {
        taaOn: { stats: hallTaaOn, anomalies: hallTaaOnAnom },
        taaOff: { stats: hallTaaOff, anomalies: hallTaaOffAnom }
      },
      consoleErrors
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    lock.release();
  }
}

// ── Phase 3: Sponza GI/SSSR A/B + Bistro puddle-low SSSR Forced-ON A/B ───────

async function runPhase3SponzaAndBistroAB(viteUrl) {
  const out = {};

  // 3A. Sponza GI ON/OFF + SSSR ON/OFF after giWorldReady
  console.log("\n[batch3] Phase 3A: Sponza (post-giWorldReady) GI ON/OFF & SSSR ON/OFF A/B...");
  const spDir = path.join(OUT_ROOT, "sponza-gi-sssr-ab");
  fs.mkdirSync(spDir, { recursive: true });
  const spSpec = HERO_SCENES.sponza;
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-sponza-ab", waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchBrowser(960, 540);
      browser = launched.browser;
      const page = launched.page;
      await page.goto(`${viteUrl}${spSpec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000, 4);
      await ecp(page, "visual", "set_ui_visible", { visible: false });

      // Wait up to 40s for Sponza GI world ready (Batch 1 showed ~20s)
      const tWait = Date.now();
      let giReadyAt = null;
      while ((Date.now() - tWait) / 1000 < 40) {
        const st = await readGiStatus(page);
        if (st?.giWorldReady === true) {
          giReadyAt = +((Date.now() - tWait) / 1000).toFixed(1);
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      console.log(`[batch3]   Sponza giReadyAt=${giReadyAt}s`);
      await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });

      const vps = spSpec.viewpoints.filter((v) => v.name === "atrium" || v.name === "arcade");
      const legs = { baseline: {}, giOff: {}, ssrOff: {} };

      // Leg 1: Baseline (GI=on, SSSR=on)
      for (const vp of vps) {
        await ecp(page, "camera", "set_pose", { position: vp.position, target: vp.target });
        await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
        legs.baseline[vp.name] = {
          aov: await captureAovPack(page, path.join(spDir, "baseline", vp.name), ["linear_hdr", "indirect_diffuse", "indirect_specular", "ao"]),
          perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
        };
      }

      // Leg 2: GI OFF
      await ecp(page, "perf", "set_effects", { gi: false });
      for (const vp of vps) {
        await ecp(page, "camera", "set_pose", { position: vp.position, target: vp.target });
        await ecp(page, "visual", "wait_settle", { frames: 20, waitVsmClean: true, timeoutMs: 20_000 });
        legs.giOff[vp.name] = {
          aov: await captureAovPack(page, path.join(spDir, "gi_off", vp.name), ["linear_hdr", "indirect_diffuse", "indirect_specular"]),
          perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
        };
      }

      // Leg 3: GI ON, SSSR OFF
      await ecp(page, "perf", "set_effects", { gi: true, sssr: false });
      for (const vp of vps) {
        await ecp(page, "camera", "set_pose", { position: vp.position, target: vp.target });
        await ecp(page, "visual", "wait_settle", { frames: 20, waitVsmClean: true, timeoutMs: 20_000 });
        legs.ssrOff[vp.name] = {
          aov: await captureAovPack(page, path.join(spDir, "ssr_off", vp.name), ["linear_hdr", "indirect_specular"]),
          perf: await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" })
        };
      }

      // Diff ablations (Python CPU)
      const diffs = {};
      for (const vp of vps) {
        for (const [tag, offLeg] of [["gi", "giOff"], ["sssr", "ssrOff"]]) {
          const diffDir = path.join(spDir, `diff_${tag}_${vp.name}`);
          fs.mkdirSync(diffDir, { recursive: true });
          runAuditPython(VISUAL_SCRIPT, [
            "diff-ablation",
            "--on", legs.baseline[vp.name].aov.exrPath,
            "--off", legs[offLeg][vp.name].aov.exrPath,
            "--out", diffDir,
            "--label", `sponza_${tag}_${vp.name}`,
            "--channel", "linear_hdr"
          ]);
          diffs[`${tag}_${vp.name}`] = JSON.parse(fs.readFileSync(path.join(diffDir, "ablation_report.json"), "utf8"));
        }
      }
      out.sponzaAB = { giReadyAtSec: giReadyAt, legs, diffs };
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }

  // 3B. Bistro puddle-low SSSR default (false) vs forced ON (true)
  console.log("\n[batch3] Phase 3B: Bistro puddle-low SSSR default(OFF) vs forced ON A/B...");
  const biDir = path.join(OUT_ROOT, "bistro-puddle-sssr-ab");
  fs.mkdirSync(biDir, { recursive: true });
  const biSpec = HERO_SCENES.bistro;
  {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "batch3-bistro-sssr", waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchBrowser(960, 540);
      browser = launched.browser;
      const page = launched.page;
      await page.goto(`${viteUrl}${biSpec.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 120_000, 4);
      await ecp(page, "visual", "set_ui_visible", { visible: false });
      await ecp(page, "visual", "wait_settle", { frames: 30, waitVsmClean: true, timeoutMs: 25_000 });

      const puddleVp = biSpec.viewpoints.find((v) => v.name === "puddle-low");
      await ecp(page, "camera", "set_pose", { position: puddleVp.position, target: puddleVp.target });
      await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
      const initialDiag = await readGiStatus(page);
      const offAov = await captureAovPack(page, path.join(biDir, "sssr_default_off"), ["linear_hdr", "indirect_specular", "roughness_metallic"]);
      const offPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });

      await ecp(page, "perf", "set_effects", { sssr: true });
      await ecp(page, "visual", "wait_settle", { frames: 24, waitVsmClean: true, timeoutMs: 20_000 });
      const onDiag = await readGiStatus(page);
      const onAov = await captureAovPack(page, path.join(biDir, "sssr_forced_on"), ["linear_hdr", "indirect_specular", "roughness_metallic"]);
      const onPerf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" });
      const puddleProbe = await ecp(page, "visual", "inspect_pixel_full", { x: 480, y: 420 }).catch((e) => ({ error: String(e) }));
      const sssrHitMiss = await readDebugViewStats(page, "screen-space-reflection-hit-miss", path.join(biDir, "debug_hit_miss.png")).catch((e) => ({ error: String(e) }));
      await ecp(page, "visual", "set_debug_view", { mode: "none" });

      const diffDir = path.join(biDir, "diff_puddle_sssr");
      fs.mkdirSync(diffDir, { recursive: true });
      runAuditPython(VISUAL_SCRIPT, [
        "diff-ablation",
        "--on", onAov.exrPath,
        "--off", offAov.exrPath,
        "--out", diffDir,
        "--label", "bistro_puddle_sssr",
        "--channel", "linear_hdr"
      ]);
      const diffReport = JSON.parse(fs.readFileSync(path.join(diffDir, "ablation_report.json"), "utf8"));
      out.bistroPuddleSssrAB = { initialSssrSettings: initialDiag?.sssrSettings, forcedSssrSettings: onDiag?.sssrSettings, offAov, offPerf, onAov, onPerf, puddleProbe, sssrHitMiss, diffReport };
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }
  return out;
}

// ── Phase 4: Full 3 Hero Scenes x 4 Trajectories Temporal Suite ──────────────

function runPhase4TemporalSuites() {
  const suites = {};
  for (const sceneKey of ["warehouse", "sponza", "bistro"]) {
    console.log(`\n[batch3] Phase 4: Temporal Suite [${sceneKey}] (4 trajectories: ColorVideoVDP CUDA + Motion-Warp)...`);
    const outDir = path.join(OUT_ROOT, `temporal-suite-${sceneKey}`);
    fs.mkdirSync(outDir, { recursive: true });
    try {
      runNode("tools/audit/run-audit.mjs", [
        "--mode", "temporal-suite",
        "--scene", sceneKey,
        "--out", outDir,
        "--width", "960",
        "--height", "540"
      ], 480_000);
      const pktPath = path.join(outDir, "audit-packet.json");
      if (fs.existsSync(pktPath)) {
        suites[sceneKey] = JSON.parse(fs.readFileSync(pktPath, "utf8")).results?.temporalSuite ?? null;
      }
    } catch (e) {
      console.error(`[batch3] Temporal suite [${sceneKey}] failed:`, e.message);
      suites[sceneKey] = { error: e.message };
    }
  }
  return suites;
}

// ── Phase 5: Transparency & Atmosphere Module Quick Health Check ─────────────

async function runPhase5ModuleHealthChecks(viteUrl) {
  console.log("\n[batch3] Phase 5: Transparency & Sky-Weather-Showcase quick health check...");
  const modules = [
    { id: "transparency", path: "/examples/modules/transparency/?audit=1&renderScale=1" },
    { id: "sky-weather-showcase", path: "/examples/modules/sky-weather-showcase/?audit=1&renderScale=1" }
  ];
  const results = {};
  for (const mod of modules) {
    const modDir = path.join(OUT_ROOT, `module-${mod.id}`);
    fs.mkdirSync(modDir, { recursive: true });
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `batch3-mod-${mod.id}`, waitMs: 120_000 });
    let browser = null;
    try {
      const launched = await launchBrowser(960, 540);
      browser = launched.browser;
      const page = launched.page;
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));

      await page.goto(`${viteUrl}${mod.path}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
      await waitEcpReady(page, 60_000, 4);
      await ecp(page, "visual", "set_ui_visible", { visible: false }).catch(() => {});
      await ecp(page, "visual", "wait_settle", { frames: 20, timeoutMs: 20_000 });

      const health = await ecp(page, "session", "health", {});
      const fg = await ecp(page, "graph", "snapshot", {}).catch((e) => ({ error: String(e) }));
      const anomalies = await ecp(page, "visual", "scan_anomalies", { channel: "linear_hdr", fireflyThreshold: 100 }).catch((e) => ({ error: String(e) }));
      const aov = await captureAovPack(page, modDir, ["pre_taa_hdr", "linear_hdr"]).catch((e) => ({ error: String(e) }));
      const perf = await ecp(page, "perf", "capture", { frames: 16, warmup: 4, profile: "work" }).catch((e) => ({ error: String(e) }));

      results[mod.id] = {
        pageErrors,
        health,
        passCount: fg?.passes?.length ?? null,
        passNames: (fg?.passes || []).map((p) => p.name || p.id),
        anomalies,
        aov,
        perfTopScopes: perf?.topScopes?.slice(0, 12) ?? null,
        gpuCommandMs: perf?.gpuCommandMs ?? null
      };
    } catch (e) {
      results[mod.id] = { error: String(e) };
    } finally {
      if (browser) await browser.close().catch(() => {});
      lock.release();
    }
  }
  return results;
}

async function main() {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const vite = await ensureVite();
  const packet = {
    schema: "eengine-deep-audit-batch3-v1",
    generatedAt: new Date().toISOString(),
    outRoot: OUT_ROOT
  };

  try {
    try {
      packet.giLabDeep = runPhase1GiLabExrAnalysis();
    } catch (e) {
      console.error("[batch3] Phase 1 failed:", e.message);
      packet.giLabDeep = { error: e.message };
    }

    try {
      packet.warehouseDeep = await runPhase2WarehouseDeep(vite.url);
    } catch (e) {
      console.error("[batch3] Phase 2 failed:", e.message);
      packet.warehouseDeep = { error: e.message };
    }

    try {
      packet.heroAB = await runPhase3SponzaAndBistroAB(vite.url);
    } catch (e) {
      console.error("[batch3] Phase 3 failed:", e.message);
      packet.heroAB = { error: e.message };
    }

    packet.temporalSuites = runPhase4TemporalSuites();
    packet.moduleHealth = await runPhase5ModuleHealthChecks(vite.url);

    const outPath = path.join(OUT_ROOT, "batch3-packet.json");
    fs.writeFileSync(outPath, JSON.stringify(packet, null, 2), "utf8");
    console.log(`\n[batch3] COMPLETE -> ${outPath}`);
  } finally {
    vite.stop();
  }
}

main().catch((err) => {
  console.error("[batch3] FATAL:", err);
  process.exit(1);
});
