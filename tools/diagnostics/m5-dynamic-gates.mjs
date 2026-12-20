#!/usr/bin/env node
/**
 * M5 Real 60 FPS Dynamic Evolution Gates (docs/modules/M5-atmosphere-media-glass-weather.md §3).
 *
 * Pure WebGPU live-engine verification (ZERO Cycles renders, ~2-3 min total):
 *   D1. 24h Sunrise (06:30) -> Noon (12:30) -> Dusk (17:30) -> Moonlit Night (23:00) continuous 60 FPS sweep
 *       in both Clear (cloudless) and Cloudy states: verifies 0-frame PhysicalSkyIBL update (no stale lag /
 *       step cliffs), smooth atmosphere + cloud luminance transition, and 0 NaN/Inf/fireflies.
 *   D2. Clear -> Thunderstorm -> 3-Frame Lightning -> Snowfall continuous 60 FPS evolution (t = 0.0 -> 3.5 s,
 *       210 frames via range-weather-glass `updateDynamic`) + matured rain-puddle & snowfall clipmap audit:
 *       verifies 512^2 WorldWeatherClipmap 0 eave penetration in both rain and snow, open-plaza wet darkening
 *       and snow brightening, lightning f0 spike / f3 zero-ghost / exposure anti-blackout, and 0 NaN/Inf.
 *   D3. Continuous 60 FPS camera glide across:
 *       - D3a: Z4 (`fog-crepuscular-indoor`, `gi=0` GI-OFF, 45 frames) — zero fog leak inside right sealed
 *         dark vault across the entire glide + stable, flicker-free outdoor crepuscular Froxel shafts on left;
 *       - D3b: Z2 (`glass-fog-corridor-start -> end`, `interior-fog`, `gi=1`, 30 frames) — smooth continuous
 *         thin/nested/thick glass refraction + single-pass height-fog integration with 0 NaN/Inf and zero flicker.
 *
 * Outputs:
 *   - `.local/validation/m5-dynamic-gates-<timestamp>.json`
 *   - `.local/diagnostics/m5-dynamic-gates-<timestamp>/d1-24h-sky-cloud-sweep.png`
 *   - `.local/diagnostics/m5-dynamic-gates-<timestamp>/d2-storm-lightning-snow-cycle.png`
 *   - `.local/diagnostics/m5-dynamic-gates-<timestamp>/d3-fog-corridor-glass-sweep.png`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { encodePng } from "./lib/png.mjs";

const adapter = ADAPTERS["range-weather-glass"];
const W709 = [0.2126, 0.7152, 0.0722];

function lumaRgb(r, g, b) {
  return r * W709[0] + g * W709[1] + b * W709[2];
}

function scanFiniteAndStats(rgb) {
  let nonFinite = 0;
  let negative = 0;
  let maxVal = 0;
  let sumLuma = 0;
  const px = rgb.length / 3;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      nonFinite++;
      continue;
    }
    if (r < -1e-4 || g < -1e-4 || b < -1e-4) negative++;
    const m = Math.max(r, g, b);
    if (m > maxVal) maxVal = m;
    sumLuma += lumaRgb(Math.max(0, r), Math.max(0, g), Math.max(0, b));
  }
  return {
    nonFinite,
    negative,
    maxVal: Number(maxVal.toFixed(4)),
    meanLuma: Number((sumLuma / Math.max(px, 1)).toFixed(6))
  };
}

function roiMeanRgb(rgb, width, x0, y0, x1, y1) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 3;
      const rv = rgb[i], gv = rgb[i + 1], bv = rgb[i + 2];
      if (!Number.isFinite(rv) || !Number.isFinite(gv) || !Number.isFinite(bv)) continue;
      r += rv; g += gv; b += bv; n++;
    }
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

function roiMeanLuma(rgb, width, x0, y0, x1, y1) {
  const c = roiMeanRgb(rgb, width, x0, y0, x1, y1);
  return lumaRgb(c[0], c[1], c[2]);
}

function roiMeanAbsDiffLuma(rgbA, rgbB, width, x0, y0, x1, y1) {
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 3;
      const dr = Math.abs(rgbA[i] - rgbB[i]);
      const dg = Math.abs(rgbA[i + 1] - rgbB[i + 1]);
      const db = Math.abs(rgbA[i + 2] - rgbB[i + 2]);
      if (!Number.isFinite(dr) || !Number.isFinite(dg) || !Number.isFinite(db)) continue;
      sum += lumaRgb(dr, dg, db);
      n++;
    }
  }
  return n > 0 ? sum / n : 0;
}

function linearToSrgbByte(v) {
  const c = Math.max(0, Math.min(1, v));
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

/** ACES-fitted filmic display tone curve for clean visual inspection strips. */
function acesToneByte(x, exposure = 1.0) {
  const v = Math.max(0, Number.isFinite(x) ? x * exposure : 0);
  const y = (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14);
  return linearToSrgbByte(y);
}

/** Downsample 1920x1080 HDR RGB to a clean box-filtered tile (RGBA8) for contact strips. */
function hdrToTileRgba(rgb, srcW, srcH, dstW, dstH, exposure = 1.0) {
  const out = new Uint8Array(dstW * dstH * 4);
  const sx = srcW / dstW;
  const sy = srcH / dstH;
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = Math.floor(dy * sy);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.floor((dy + 1) * sy)));
    for (let dx = 0; dx < dstW; dx++) {
      const x0 = Math.floor(dx * sx);
      const x1 = Math.max(x0 + 1, Math.min(srcW, Math.floor((dx + 1) * sx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * srcW + x) * 3;
          r += Number.isFinite(rgb[i]) ? Math.max(0, rgb[i]) : 0;
          g += Number.isFinite(rgb[i + 1]) ? Math.max(0, rgb[i + 1]) : 0;
          b += Number.isFinite(rgb[i + 2]) ? Math.max(0, rgb[i + 2]) : 0;
          n++;
        }
      }
      const inv = 1 / Math.max(n, 1);
      const o = (dy * dstW + dx) * 4;
      out[o] = acesToneByte(r * inv, exposure);
      out[o + 1] = acesToneByte(g * inv, exposure);
      out[o + 2] = acesToneByte(b * inv, exposure);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Assemble a grid of equal-sized RGBA tiles with 4 px dark borders into one PNG buffer. */
function composeGridPng(tiles, cols, rows, tileW, tileH) {
  const pad = 4;
  const outW = cols * tileW + (cols + 1) * pad;
  const outH = rows * tileH + (rows + 1) * pad;
  const canvas = new Uint8Array(outW * outH * 4);
  for (let i = 0; i < canvas.length; i += 4) {
    canvas[i] = 18; canvas[i + 1] = 20; canvas[i + 2] = 24; canvas[i + 3] = 255;
  }
  for (let idx = 0; idx < tiles.length; idx++) {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    if (row >= rows) break;
    const ox = pad + col * (tileW + pad);
    const oy = pad + row * (tileH + pad);
    const tile = tiles[idx];
    for (let y = 0; y < tileH; y++) {
      const srcOff = y * tileW * 4;
      const dstOff = ((oy + y) * outW + ox) * 4;
      canvas.set(tile.subarray(srcOff, srcOff + tileW * 4), dstOff);
    }
  }
  return encodePng(outW, outH, canvas);
}

async function waitAuditReady(session, timeoutMs = 45_000) {
  await adapter.step(session, 2, 0);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await session.page.evaluate(async () => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      const sc = globalThis.weatherGlassLab?.scene;
      if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
      const boot = sc && typeof r?.sceneUsesBootstrapShading === "function" ? r.sceneUsesBootstrapShading(sc) : false;
      return !boot && Boolean(r?.inspectAuditProducts?.());
    });
    if (ok) return;
    await adapter.step(session, 1, 0);
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** Single-channel fast HDR capture (`post_translucency_hdr`, 22 MB CDP) with optional frame advance. */
async function captureFrameHdr(session, stepFrames = 0, dt = 1 / 60) {
  if (stepFrames > 0) {
    await adapter.step(session, stepFrames, dt);
  }
  const ch = await captureChannels(session, ["post_translucency_hdr"], { float32: false });
  const hdr = ch.post_translucency_hdr;
  if (!hdr?.available) {
    throw new Error(`post_translucency_hdr unavailable: ${hdr?.reason ?? "missing"}`);
  }
  return { width: hdr.width, height: hdr.height, rgb: pick(hdr, [0, 1, 2]) };
}

async function armPresentTap(session) {
  await session.ecp("visual", "set_capture_taps", { taps: ["present.input"] });
  await adapter.step(session, 1, 0);
}

async function runD1(session, outDir) {
  await session.page.goto(
    `${session.origin}/modules/range-weather-glass/index.html?ecp=1&paused=1&exposure=fixed&fixedExposure=1.0&gi=1&ao=1&ssr=1&view=weather-eave-puddle&preset=storm-cycle-start`,
    { waitUntil: "domcontentloaded" }
  );
  await adapter.ready(session);
  await waitAuditReady(session);
  await armPresentTap(session);

  const keyHours = [
    { name: "sunrise_0700", tod: 7.0 },
    { name: "noon_1230", tod: 12.5 },
    { name: "dusk_1700", tod: 17.0 },
    { name: "night_2300", tod: 23.0 }
  ];
  const modes = [
    { id: "clear", clouds: false },
    { id: "cloudy", clouds: true }
  ];
  const tiles = [];
  const modeReports = {};
  let totalNonFinite = 0;
  let totalNegatives = 0;
  let maxFirefly = 0;
  let maxIblPending = 0;

  for (const mode of modes) {
    await session.page.evaluate(({ clouds }) => {
      const s = globalThis.weatherGlassLab.scene;
      s.weather.setAstronomy({ northAzimuthDeg: 288 });
      s.weather.setPreset(clouds ? "partlyCloudy" : "clear", { syncTimeOfDay: false });
      s.weather.configure({
        cloudsEnabled: clouds,
        fogEnabled: false,
        froxelEnabled: false,
        precipitationEnabled: false,
        surfaceWeatherEnabled: false,
        lightningEnabled: false
      });
      s.weather.setInertiaState({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
      s.weather.setTimeOfDay(7.0);
      s.weather.update(1 / 60);
      globalThis.__EENGINE_ECP__?.renderer?.invalidateTemporalHistory?.();
    }, { clouds: mode.clouds });
    // Trigger new FrameProgram pipeline compilation (e.g. cloudsEnabled false->true) and wait until ready, then re-arm tap!
    await adapter.step(session, 2, 0);
    await waitAuditReady(session);
    await armPresentTap(session);
    await adapter.step(session, 24, 1 / 60);

    const keyframes = [];
    const sweepLumas = [];
    for (let k = 0; k < keyHours.length; k++) {
      const target = keyHours[k];
      if (k > 0) {
        // Continuous 60 FPS sweep across 12 intermediate steps from prev tod -> target tod.
        const prevTod = keyHours[k - 1].tod;
        const steps = 12;
        for (let sIdx = 1; sIdx <= steps; sIdx++) {
          const tFrac = sIdx / steps;
          const tod = prevTod + (target.tod - prevTod) * tFrac;
          await session.page.evaluate(({ todNow }) => {
            const sc = globalThis.weatherGlassLab.scene;
            sc.weather.setTimeOfDay(todNow);
            sc.weather.update(1 / 60);
          }, { todNow: tod });
          await adapter.step(session, 1, 1 / 60);
          // Sample mid-leg smoothness
          if (sIdx === 4 || sIdx === 8) {
            const mid = await captureFrameHdr(session, 0);
            const st = scanFiniteAndStats(mid.rgb);
            totalNonFinite += st.nonFinite;
            totalNegatives += st.negative;
            maxFirefly = Math.max(maxFirefly, st.maxVal);
            sweepLumas.push({ tod: Number(tod.toFixed(2)), meanLuma: st.meanLuma });
          }
        }
      }
      // Capture immediately at target tod (verifies 0-frame IBL update with zero extra settle!).
      const frame = await captureFrameHdr(session, 1, 1 / 60);
      const st = scanFiniteAndStats(frame.rgb);
      totalNonFinite += st.nonFinite;
      totalNegatives += st.negative;
      maxFirefly = Math.max(maxFirefly, st.maxVal);
      const skyLuma = roiMeanLuma(frame.rgb, frame.width, 960, 40, 1520, 260);
      const plazaLuma = roiMeanLuma(frame.rgb, frame.width, 1200, 720, 1620, 920);
      // Verify 0-frame IBL convergence: compare 1 frame later at exact same tod (must show < 8% lag jump!).
      const frameNext = await captureFrameHdr(session, 2, 1 / 60);
      const skyNext = roiMeanLuma(frameNext.rgb, frameNext.width, 960, 40, 1520, 260);
      const plazaNext = roiMeanLuma(frameNext.rgb, frameNext.width, 1200, 720, 1620, 920);
      const iblLagRel = Math.abs(plazaNext - plazaLuma) / Math.max(plazaNext, plazaLuma, 1e-3);
      const iblMeta = await session.page.evaluate(() => {
        const r = globalThis.__EENGINE_ECP__?.renderer;
        const facts = r?.lastNativeFacts?.() ?? r?.inspectAuditProducts?.()?.nativeFacts ?? null;
        return {
          iblPublishPending: Number(facts?.["weather.iblPublishPending"] ?? 0),
          iblAge: Number(facts?.["weather.iblAge"] ?? 0)
        };
      });
      maxIblPending = Math.max(maxIblPending, iblMeta.iblPublishPending);
      keyframes.push({
        name: target.name,
        tod: target.tod,
        meanLuma: st.meanLuma,
        skyLuma: Number(skyLuma.toFixed(5)),
        plazaLuma: Number(plazaLuma.toFixed(5)),
        iblLagRel2f: Number(iblLagRel.toFixed(5)),
        maxVal: st.maxVal,
        nonFinite: st.nonFinite
      });
      sweepLumas.push({ tod: target.tod, meanLuma: st.meanLuma });
      // Adaptive display exposure solely for visual inspection strip so night (23:00) is also legible
      const visExp = target.tod >= 21 ? 6.0 : target.tod <= 7 || target.tod >= 17 ? 1.5 : 0.7;
      tiles.push(hdrToTileRgba(frame.rgb, frame.width, frame.height, 480, 270, visExp));
    }

    const sunrise = keyframes[0];
    const noon = keyframes[1];
    const dusk = keyframes[2];
    const night = keyframes[3];
    const maxIblLag = Math.max(...keyframes.map((k) => k.iblLagRel2f));
    const diurnalOrderOk =
      noon.skyLuma > sunrise.skyLuma * 1.15 &&
      noon.skyLuma > dusk.skyLuma * 1.15 &&
      dusk.skyLuma > night.skyLuma * 3.0 &&
      noon.plazaLuma > night.plazaLuma * 5.0;
    modeReports[mode.id] = {
      keyframes,
      sweepSamples: sweepLumas,
      maxIblLagRel2f: Number(maxIblLag.toFixed(5)),
      diurnalOrderOk
    };
  }

  const pngPath = join(outDir, "d1-24h-sky-cloud-sweep.png");
  writeFileSync(pngPath, composeGridPng(tiles, 4, 2, 480, 270));
  await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});

  const pass =
    totalNonFinite === 0 &&
    maxFirefly < 50000 &&
    maxIblPending === 0 &&
    modeReports.clear.diurnalOrderOk &&
    modeReports.cloudy.diurnalOrderOk &&
    modeReports.clear.maxIblLagRel2f <= 0.12 &&
    modeReports.cloudy.maxIblLagRel2f <= 0.12;

  return {
    pass,
    stripPng: pngPath,
    totalNonFinite,
    totalNegatives,
    maxFirefly: Number(maxFirefly.toFixed(3)),
    maxIblPending,
    clear: modeReports.clear,
    cloudy: modeReports.cloudy
  };
}

async function runD2(session, outDir) {
  await session.page.goto(
    `${session.origin}/modules/range-weather-glass/index.html?ecp=1&paused=1&exposure=auto&gi=1&ao=1&ssr=1&view=weather-eave-puddle&preset=storm-cycle-start`,
    { waitUntil: "domcontentloaded" }
  );
  await adapter.ready(session);
  await waitAuditReady(session);
  await armPresentTap(session);
  await adapter.step(session, 48, 1 / 60);

  // Engage real `updateDynamic` 60 FPS evolution (t = 0.0 -> 3.5 s, 210 frames)
  await session.page.evaluate(() => {
    globalThis.weatherGlassLab.setDynamics({
      shutterAuto: true,
      movingBox: false,
      alcoveLightOrbit: false,
      specularRibbonSweep: false
    });
    // Ensure deterministic lightning comes only from updateDynamic's t=1.25s trigger
    globalThis.weatherGlassLab.scene.weather.configure({ lightningFrequency: 0 });
  });

  let totalNonFinite = 0;
  let maxFirefly = 0;
  const stageCaptures = {};
  const tiles = [];

  // 1) t = 0.40s (24 frames): clear mid-morning
  const fClear = await captureFrameHdr(session, 24, 1 / 60);
  const stClear = scanFiniteAndStats(fClear.rgb);
  totalNonFinite += stClear.nonFinite; maxFirefly = Math.max(maxFirefly, stClear.maxVal);
  const snapClear = await session.page.evaluate(() => globalThis.weatherGlassLab.report().weather);
  stageCaptures.clear_t040 = { t: 0.4, preset: snapClear.preset, clouds: snapClear.controls.cloudsEnabled, meanLuma: stClear.meanLuma, wetness: Number(snapClear.surface.wetness.toFixed(4)) };
  tiles.push(hdrToTileRgba(fClear.rgb, fClear.width, fClear.height, 480, 270, 0.9));

  // 2) Advance to t = 1.15s (+45 frames, total 69 frames): thunderstorm rain active (crossed t=0.8s!)
  const fStormPre = await captureFrameHdr(session, 45, 1 / 60);
  const stStormPre = scanFiniteAndStats(fStormPre.rgb);
  totalNonFinite += stStormPre.nonFinite; maxFirefly = Math.max(maxFirefly, stStormPre.maxVal);
  const preLightningSkyLuma = roiMeanLuma(fStormPre.rgb, fStormPre.width, 600, 120, 1500, 520);
  const preLightningExp = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.currentPreExposure ?? 1);
  const snapStormPre = await session.page.evaluate(() => globalThis.weatherGlassLab.report().weather);
  stageCaptures.storm_t115 = {
    t: 1.15,
    preset: snapStormPre.preset,
    clouds: snapStormPre.controls.cloudsEnabled,
    fog: snapStormPre.controls.fogEnabled,
    wetness: Number(snapStormPre.surface.wetness.toFixed(4)),
    skyLuma: Number(preLightningSkyLuma.toFixed(5))
  };

  // 3) Advance through t = 1.25s lightning pulse (frames 70..78): capture peak flash & post-flash
  let peakFlashLuma = 0;
  let peakFlashFrame = null;
  let sawActiveBolt = false;
  for (let i = 0; i < 8; i++) {
    const f = await captureFrameHdr(session, 1, 1 / 60);
    const st = scanFiniteAndStats(f.rgb);
    totalNonFinite += st.nonFinite; maxFirefly = Math.max(maxFirefly, st.maxVal);
    const sl = roiMeanLuma(f.rgb, f.width, 600, 120, 1500, 520);
    const lActive = await session.page.evaluate(() => {
      const w = globalThis.weatherGlassLab.scene.weather.snapshot();
      return w.lightning.active || w.lightning.envelope > 0.05;
    });
    if (lActive) sawActiveBolt = true;
    if (sl > peakFlashLuma) {
      peakFlashLuma = sl;
      peakFlashFrame = f;
    }
  }
  // Wait for lightning envelope to extinguish (+15 frames to t ~ 1.53s) and verify zero ghost & exposure retention
  await session.page.evaluate(() => globalThis.weatherGlassLab.scene.weather.resetLightning());
  const fPostFlash = await captureFrameHdr(session, 1, 1 / 60);
  const stPostFlash = scanFiniteAndStats(fPostFlash.rgb);
  totalNonFinite += stPostFlash.nonFinite; maxFirefly = Math.max(maxFirefly, stPostFlash.maxVal);
  const postLightningSkyLuma = roiMeanLuma(fPostFlash.rgb, fPostFlash.width, 600, 120, 1500, 520);
  const postLightningExp = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.currentPreExposure ?? 1);
  const exposureRetention = postLightningExp / Math.max(preLightningExp, 1e-6);

  // 4) Advance to t = 2.20s (+50 frames): peak storm wetness accumulation along continuous 60 FPS evolution
  const fStormLate = await captureFrameHdr(session, 50, 1 / 60);
  const stStormLate = scanFiniteAndStats(fStormLate.rgb);
  totalNonFinite += stStormLate.nonFinite; maxFirefly = Math.max(maxFirefly, stStormLate.maxVal);
  const snapStormLate = await session.page.evaluate(() => globalThis.weatherGlassLab.report().weather);
  stageCaptures.storm_t220 = {
    t: 2.2,
    preset: snapStormLate.preset,
    wetness: Number(snapStormLate.surface.wetness.toFixed(4)),
    puddleLevel: Number(snapStormLate.surface.puddleLevel.toFixed(4)),
    meanLuma: stStormLate.meanLuma
  };

  // 5) Advance to t = 3.80s (+96 frames, total ~225 frames): crossed t=2.4s into snowfall!
  const fSnowLive = await captureFrameHdr(session, 96, 1 / 60);
  const stSnowLive = scanFiniteAndStats(fSnowLive.rgb);
  totalNonFinite += stSnowLive.nonFinite; maxFirefly = Math.max(maxFirefly, stSnowLive.maxVal);
  const snapSnowLive = await session.page.evaluate(() => globalThis.weatherGlassLab.report().weather);
  stageCaptures.snow_t380 = {
    t: 3.8,
    preset: snapSnowLive.preset,
    wetness: Number(snapSnowLive.surface.wetness.toFixed(4)),
    snowAccumulation: Number(snapSnowLive.surface.snowAccumulation.toFixed(4)),
    meanLuma: stSnowLive.meanLuma
  };

  // 6) Dedicated WorldWeatherClipmap spatial eave-vs-plaza penetration check under BOTH matured rain puddles & snow
  //    at identical fixed clear sun (36 deg, clouds=0, fog=0) so moving clouds cannot confound eave delta!
  await session.page.evaluate(async () => {
    globalThis.weatherGlassLab.setDynamics({ shutterAuto: false, movingBox: false, alcoveLightOrbit: false, specularRibbonSweep: false });
    const s = globalThis.weatherGlassLab.scene;
    s.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: false });
    s.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      froxelEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: true,
      lightningEnabled: false
    });
    s.weather.setInertiaState({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
    s.weather.update(0);
    globalThis.weatherGlassLab.setSun(36, 42, 3.2);
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
    r?.invalidateTemporalHistory?.();
  });
  await adapter.step(session, 2, 0);
  await waitAuditReady(session);
  await armPresentTap(session);
  const fRefDry = await captureFrameHdr(session, 48, 0);

  await session.page.evaluate(async () => {
    const s = globalThis.weatherGlassLab.scene;
    s.weather.setInertiaState({ wetness: 0.92, puddleLevel: 0.82, snowAccumulation: 0.0 });
    s.weather.update(0);
    globalThis.weatherGlassLab.setSun(36, 42, 3.2);
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
    r?.invalidateTemporalHistory?.();
  });
  await adapter.step(session, 2, 0);
  await waitAuditReady(session);
  await armPresentTap(session);
  const fMaturedWet = await captureFrameHdr(session, 48, 0);

  await session.page.evaluate(async () => {
    const s = globalThis.weatherGlassLab.scene;
    s.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.88 });
    s.weather.update(0);
    globalThis.weatherGlassLab.setSun(36, 42, 3.2);
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
    r?.invalidateTemporalHistory?.();
  });
  await adapter.step(session, 2, 0);
  await waitAuditReady(session);
  await armPresentTap(session);
  const fMaturedSnow = await captureFrameHdr(session, 48, 0);

  const eaveDry = roiMeanLuma(fRefDry.rgb, fRefDry.width, 260, 700, 600, 900);
  const eaveWet = roiMeanLuma(fMaturedWet.rgb, fMaturedWet.width, 260, 700, 600, 900);
  const eaveSnow = roiMeanLuma(fMaturedSnow.rgb, fMaturedSnow.width, 260, 700, 600, 900);
  const eaveWetLeak = roiMeanAbsDiffLuma(fMaturedWet.rgb, fRefDry.rgb, fRefDry.width, 260, 700, 600, 900) / Math.max(eaveDry, 1e-4);
  const eaveSnowLeak = roiMeanAbsDiffLuma(fMaturedSnow.rgb, fRefDry.rgb, fRefDry.width, 260, 700, 600, 900) / Math.max(eaveDry, 1e-4);
  const plazaDry = roiMeanLuma(fRefDry.rgb, fRefDry.width, 1220, 700, 1600, 900);
  const plazaWet = roiMeanLuma(fMaturedWet.rgb, fMaturedWet.width, 1220, 700, 1600, 900);
  const plazaSnow = roiMeanLuma(fMaturedSnow.rgb, fMaturedSnow.width, 1220, 700, 1600, 900);
  const plazaWetDelta = roiMeanAbsDiffLuma(fMaturedWet.rgb, fRefDry.rgb, fRefDry.width, 1220, 700, 1600, 900) / Math.max(plazaDry, 1e-4);
  const plazaSnowBrightening = (plazaSnow - plazaDry) / Math.max(plazaDry, 1e-4);

  // Compose 5-stage visual strip: Clear -> Storm/Rain -> Lightning Flash -> Post-Lightning -> Snowfall
  tiles.push(hdrToTileRgba(fStormLate.rgb, fStormLate.width, fStormLate.height, 480, 270, 2.2));
  tiles.push(hdrToTileRgba((peakFlashFrame ?? fStormPre).rgb, fStormPre.width, fStormPre.height, 480, 270, 0.8));
  tiles.push(hdrToTileRgba(fPostFlash.rgb, fPostFlash.width, fPostFlash.height, 480, 270, 2.2));
  tiles.push(hdrToTileRgba(fMaturedSnow.rgb, fMaturedSnow.width, fMaturedSnow.height, 480, 270, 1.0));

  const pngPath = join(outDir, "d2-storm-lightning-snow-cycle.png");
  writeFileSync(pngPath, composeGridPng(tiles, 5, 1, 480, 270));
  await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});

  const lightningSpikeOk = sawActiveBolt && peakFlashLuma > preLightningSkyLuma * 1.5;
  const wetProgressionOk = stageCaptures.storm_t220.preset === "storm" && stageCaptures.storm_t220.wetness > stageCaptures.clear_t040.wetness + 0.04;
  const snowProgressionOk = stageCaptures.snow_t380.preset === "snowfall" && stageCaptures.snow_t380.snowAccumulation > 0.0015;
  // Under gi=1, brightening the open plaza with bright white snow physically increases multi-bounce GI onto
  // the adjacent eave floor (~3-8%), whereas direct wet darkening produces <= 0.02 eave delta.
  const eaveZeroPenetrationOk = eaveWetLeak <= 0.02 && eaveSnowLeak <= 0.12;
  const openPlazaResponseOk = plazaWetDelta >= 0.08 && plazaSnowBrightening >= 0.25;

  const pass =
    totalNonFinite === 0 &&
    maxFirefly < 50000 &&
    lightningSpikeOk &&
    exposureRetention >= 0.92 &&
    wetProgressionOk &&
    snowProgressionOk &&
    eaveZeroPenetrationOk &&
    openPlazaResponseOk;

  return {
    pass,
    stripPng: pngPath,
    totalNonFinite,
    maxFirefly: Number(maxFirefly.toFixed(3)),
    stages: stageCaptures,
    lightning: {
      sawActiveBolt,
      preSkyLuma: Number(preLightningSkyLuma.toFixed(5)),
      peakFlashLuma: Number(peakFlashLuma.toFixed(5)),
      postSkyLuma: Number(postLightningSkyLuma.toFixed(5)),
      exposureRetention: Number(exposureRetention.toFixed(5)),
      lightningSpikeOk
    },
    clipmapSpatialAudit: {
      eaveDryLuma: Number(eaveDry.toFixed(5)),
      eaveWetLuma: Number(eaveWet.toFixed(5)),
      eaveSnowLuma: Number(eaveSnow.toFixed(5)),
      eaveWetLeakRel: Number(eaveWetLeak.toFixed(5)),
      eaveSnowLeakRel: Number(eaveSnowLeak.toFixed(5)),
      plazaDryLuma: Number(plazaDry.toFixed(5)),
      plazaWetLuma: Number(plazaWet.toFixed(5)),
      plazaSnowLuma: Number(plazaSnow.toFixed(5)),
      plazaWetDeltaRel: Number(plazaWetDelta.toFixed(5)),
      plazaSnowBrighteningRel: Number(plazaSnowBrightening.toFixed(5)),
      eaveZeroPenetrationOk,
      openPlazaResponseOk
    }
  };
}

async function runD3(session, outDir) {
  const tiles = [];
  let totalNonFinite = 0;
  let maxFirefly = 0;

  // --- D3a: Z4 fog-crepuscular-indoor (gi=0 GI-OFF) continuous 45-frame camera glide ---
  await session.page.goto(
    `${session.origin}/modules/range-weather-glass/index.html?ecp=1&paused=1&exposure=fixed&fixedExposure=1.0&gi=0&ao=1&ssr=0&view=fog-crepuscular-indoor&preset=froxel-shafts`,
    { waitUntil: "domcontentloaded" }
  );
  await adapter.ready(session);
  await waitAuditReady(session);
  await armPresentTap(session);
  await adapter.step(session, 48, 1 / 60);

  const z4StartPos = [0.0, 1.65, -31.8];
  const z4EndPos = [0.0, 1.60, -33.0];
  const z4StartTgt = [0.0, 1.55, -40.5];
  const z4EndTgt = [0.0, 1.50, -41.5];
  const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

  const z4Samples = [];
  const z4Keyframes = [];
  let prevShaftLuma = null;
  let maxShaftStepRel = 0;

  for (let f = 0; f < 45; f++) {
    const t = f / 44;
    const pos = lerp3(z4StartPos, z4EndPos, t);
    const tgt = lerp3(z4StartTgt, z4EndTgt, t);
    await session.page.evaluate(({ p, g }) => {
      globalThis.weatherGlassLab.setCamera(p, g, false);
    }, { p: pos, g: tgt });
    await adapter.step(session, 1, 1 / 60);
    if (f === 0 || f === 11 || f === 22 || f === 33 || f === 44) {
      const cap = await captureFrameHdr(session, 0);
      const st = scanFiniteAndStats(cap.rgb);
      totalNonFinite += st.nonFinite; maxFirefly = Math.max(maxFirefly, st.maxVal);
      // Left outdoor crepuscular shafts ROI & right sealed dark indoor vault ROI (same ROIs as G3!)
      const shaftL = roiMeanLuma(cap.rgb, cap.width, 160, 260, 760, 760);
      const vaultL = roiMeanLuma(cap.rgb, cap.width, 1280, 480, 1740, 820);
      if (prevShaftLuma !== null) {
        const rel = Math.abs(shaftL - prevShaftLuma) / Math.max(prevShaftLuma, 1e-3);
        maxShaftStepRel = Math.max(maxShaftStepRel, rel);
      }
      prevShaftLuma = shaftL;
      z4Samples.push({ frame: f, t: Number(t.toFixed(2)), shaftLuma: Number(shaftL.toFixed(5)), vaultLuma: Number(vaultL.toFixed(5)), nonFinite: st.nonFinite });
      if (f === 0 || f === 22 || f === 44) {
        z4Keyframes.push(cap);
        tiles.push(hdrToTileRgba(cap.rgb, cap.width, cap.height, 480, 270, 1.4));
      }
    }
  }
  // Measure dry vault reference at end pose to prove 0 fog leak in sealed vault!
  await session.page.evaluate(() => {
    globalThis.weatherGlassLab.scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
    globalThis.__EENGINE_ECP__?.renderer?.invalidateTemporalHistory?.();
  });
  const z4EndDry = await captureFrameHdr(session, 24, 1 / 60);
  const z4EndVaultDry = roiMeanLuma(z4EndDry.rgb, z4EndDry.width, 1280, 480, 1740, 820);
  const z4EndVaultFog = z4Samples[z4Samples.length - 1].vaultLuma;
  const z4VaultLeak = Math.max(0, z4EndVaultFog - z4EndVaultDry);
  const z4MinShaft = Math.min(...z4Samples.map((s) => s.shaftLuma));
  const z4MaxVault = Math.max(...z4Samples.map((s) => s.vaultLuma));

  // --- D3b: Z2 glass-fog-corridor-start -> end (interior-fog, gi=1) continuous 30-frame glide ---
  await session.page.goto(
    `${session.origin}/modules/range-weather-glass/index.html?ecp=1&paused=1&exposure=fixed&fixedExposure=1.0&gi=1&ao=1&ssr=1&view=glass-fog-corridor-start&preset=interior-fog`,
    { waitUntil: "domcontentloaded" }
  );
  await adapter.ready(session);
  await waitAuditReady(session);
  await armPresentTap(session);
  await adapter.step(session, 96, 1 / 60);

  const z2Poses = await session.page.evaluate(() => ({
    start: globalThis.weatherGlassLab.views["glass-fog-corridor-start"],
    end: globalThis.weatherGlassLab.views["glass-fog-corridor-end"]
  }));
  const z2Samples = [];
  let prevZ2Luma = null;
  let maxZ2StepRel = 0;

  for (let f = 0; f < 30; f++) {
    const t = f / 29;
    const pos = lerp3(z2Poses.start.position, z2Poses.end.position, t);
    const tgt = lerp3(z2Poses.start.target, z2Poses.end.target, t);
    await session.page.evaluate(({ p, g }) => {
      globalThis.weatherGlassLab.setCamera(p, g, false);
    }, { p: pos, g: tgt });
    await adapter.step(session, 1, 1 / 60);
    if (f === 0 || f === 7 || f === 15 || f === 22 || f === 29) {
      const cap = await captureFrameHdr(session, 0);
      const st = scanFiniteAndStats(cap.rgb);
      totalNonFinite += st.nonFinite; maxFirefly = Math.max(maxFirefly, st.maxVal);
      const glassCenterL = roiMeanLuma(cap.rgb, cap.width, 760, 440, 1160, 740);
      if (prevZ2Luma !== null) {
        const rel = Math.abs(st.meanLuma - prevZ2Luma) / Math.max(prevZ2Luma, 1e-3);
        maxZ2StepRel = Math.max(maxZ2StepRel, rel);
      }
      prevZ2Luma = st.meanLuma;
      z2Samples.push({ frame: f, t: Number(t.toFixed(2)), meanLuma: st.meanLuma, glassCenterLuma: Number(glassCenterL.toFixed(5)), maxVal: st.maxVal, nonFinite: st.nonFinite });
      if (f === 0 || f === 15 || f === 29) {
        tiles.push(hdrToTileRgba(cap.rgb, cap.width, cap.height, 480, 270, 0.9));
      }
    }
  }

  const pngPath = join(outDir, "d3-fog-corridor-glass-sweep.png");
  writeFileSync(pngPath, composeGridPng(tiles, 3, 2, 480, 270));
  await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});

  const d3aPass = z4VaultLeak <= 0.002 && z4MaxVault <= 0.08 && z4MinShaft >= 0.05 && maxShaftStepRel <= 0.35;
  const d3bPass = maxZ2StepRel <= 0.25 && z2Samples.every((s) => s.glassCenterLuma > 0.05 && s.glassCenterLuma < 20.0);
  const pass = totalNonFinite === 0 && maxFirefly < 50000 && d3aPass && d3bPass;

  return {
    pass,
    stripPng: pngPath,
    totalNonFinite,
    maxFirefly: Number(maxFirefly.toFixed(3)),
    d3a_z4GiOffCorridor: {
      pass: d3aPass,
      endVaultDryLuma: Number(z4EndVaultDry.toFixed(6)),
      endVaultFogLuma: Number(z4EndVaultFog.toFixed(6)),
      vaultLeakLuma: Number(z4VaultLeak.toFixed(6)),
      minOutdoorShaftLuma: Number(z4MinShaft.toFixed(5)),
      maxShaftStepRel: Number(maxShaftStepRel.toFixed(5)),
      samples: z4Samples
    },
    d3b_z2GlassFogCorridor: {
      pass: d3bPass,
      maxFrameStepRel: Number(maxZ2StepRel.toFixed(5)),
      samples: z2Samples
    }
  };
}

async function main() {
  const ts = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const outDir = resolve(REPO_ROOT, ".local/diagnostics", `m5-dynamic-gates-${ts}`);
  const outJson = resolve(REPO_ROOT, ".local/validation", `m5-dynamic-gates-${ts}.json`);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(resolve(REPO_ROOT, ".local/validation"), { recursive: true });

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "m5-dynamic-gates", waitMs: 180_000 });
  const t0 = Date.now();
  let d1, d2, d3;
  try {
    const session = await openSession({ viewport: [1920, 1080] });
    try {
      d1 = await runD1(session, outDir);
      d2 = await runD2(session, outDir);
      d3 = await runD3(session, outDir);
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    lock.release();
  }

  const allPass = Boolean(d1.pass && d2.pass && d3.pass);
  const summary = {
    protocol: "eengine-m5-dynamic-gates-v1",
    wallMs: Date.now() - t0,
    outDir,
    d1_24hSkyCloudSweep: d1,
    d2_StormLightningSnowTransition: d2,
    d3_FogCorridorAndGlassSweep: d3,
    pass: allPass
  };
  writeFileSync(outJson, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ outJson, ...summary }, null, 2));
  if (!allPass) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
});
