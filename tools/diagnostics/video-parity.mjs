#!/usr/bin/env node
// Continuous dynamic-scene & FSR3/TAA video parity validator.
// Closes the static single-frame blind spot by validating an uninterrupted N-frame (default 60 FPS) dynamic sequence
// with concurrent camera motion + dynamic objects/lights + optional FSR3 upscaling (< 1.0x render scale) against a
// deterministic per-frame frozen-time (dt = 0) T2 Native-1.0x SSAA reference sequence (and optional T1 Cycles keyframes),
// scored in ColorVideoVDP TRUE VIDEO MODE (FHWC @ fps) + per-frame FLIP + motion-compensated shimmer + sharpness retention.
//
// Usage:
//   node tools/diagnostics/video-parity.mjs [--case pg-seed-gi-lab] [--poses a,b] [--frames 36] [--fps 60]
//        [--render-scale 1.0|0.77|0.67|0.58|0.50] [--dynamics all|off|box|shutter|lights] [--t2-samples 32]
//        [--domain display|taa-output] [--cycles-every 0] [--metrics-only <video-dir>]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { detectMotionShimmer, detectSharpness, disocclusionBand, referenceExposure } from "./detectors/temporal.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { encodePng } from "./lib/png.mjs";
import { resamplePlane } from "./lib/resample.mjs";
import { combineT1SeedEnsemble, exportSceneForCycles, loadT1, renderT1 } from "./oracles/t1-cycles/index.mjs";
import { accumulate, setT2, settleT2, t2Set } from "./oracles/t2-reference.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export function parseVideoArgs(argv) {
  const o = {
    caseId: "pg-seed-gi-lab",
    poses: null, // [fromPose, toPose, ...] spline keyframes
    frames: 36,
    fps: 60,
    renderScale: 1.0,
    dynamics: "all", // "all" | "off" | "box" | "shutter" | "lights"
    t2Samples: 32, // integer multiple of Halton periods (8 / 16 / 32) to eliminate fractional-phase bias
    domain: "display", // "display" (linear_hdr) | "taa-output" (CaptureTaps taa.output -> post_taa_hdr)
    warmFrames: 240,
    cyclesEvery: 0,
    cyclesSamples: 128,
    cyclesSeedCount: 1,
    cyclesJudge: false,
    renderScaleSwitch: false,
    lighting: null,
    outDir: null,
    metricsOnly: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--case") o.caseId = argv[++i];
    else if (a === "--poses") o.poses = argv[++i].split(",").filter(Boolean);
    else if (a === "--frames") o.frames = Math.max(4, Number(argv[++i]));
    else if (a === "--fps") o.fps = Math.max(1, Number(argv[++i]));
    else if (a === "--render-scale") o.renderScale = Number(argv[++i]);
    else if (a === "--dynamics") o.dynamics = argv[++i];
    else if (a === "--lighting") o.lighting = argv[++i];
    else if (a === "--t2-samples") o.t2Samples = Math.max(4, Number(argv[++i]));
    else if (a === "--domain") {
      const dom = argv[++i];
      if (dom !== "display" && dom !== "taa-output") throw new Error(`unknown --domain ${dom} (expected display|taa-output)`);
      o.domain = dom;
    }
    else if (a === "--warm-frames") o.warmFrames = Math.max(16, Number(argv[++i]));
    else if (a === "--cycles-every") o.cyclesEvery = Math.max(0, Number(argv[++i]));
    else if (a === "--cycles-samples") o.cyclesSamples = Math.max(16, Number(argv[++i]));
    else if (a === "--cycles-seed-count") o.cyclesSeedCount = Math.max(1, Math.min(8, Number(argv[++i])));
    else if (a === "--cycles-judge") o.cyclesJudge = true;
    else if (a === "--render-scale-switch") o.renderScaleSwitch = true;
    else if (a === "--out") o.outDir = resolve(argv[++i]);
    else if (a === "--metrics-only") o.metricsOnly = resolve(argv[++i]);
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

export function resolveDynamicsPatch(mode) {
  if (mode === "off") return { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
  if (mode === "box") return { shutterAuto: false, movingBox: true, alcoveLightOrbit: false };
  if (mode === "shutter") return { shutterAuto: true, movingBox: false, alcoveLightOrbit: false };
  if (mode === "lights") return { shutterAuto: false, movingBox: false, alcoveLightOrbit: true };
  return { shutterAuto: true, movingBox: true, alcoveLightOrbit: true };
}

/** Smooth C1 Catmull-Rom / cubic Hermite camera spline across >= 1 keyframe poses `{ position, target }`. */
export function evaluateCameraTrajectory(keyframes, frameIndex, totalFrames) {
  if (!keyframes.length) throw new Error("camera trajectory needs >= 1 keyframe");
  if (keyframes.length === 1 || totalFrames <= 1) {
    return { position: [...keyframes[0].position], target: [...keyframes[0].target] };
  }
  const u = Math.max(0, Math.min(1, frameIndex / (totalFrames - 1)));
  if (keyframes.length === 2) {
    const s = u * u * (3 - 2 * u);
    const lerp = (a, b) => a.map((v, k) => v + (b[k] - v) * s);
    return { position: lerp(keyframes[0].position, keyframes[1].position), target: lerp(keyframes[0].target, keyframes[1].target) };
  }
  const segs = keyframes.length - 1;
  const f = u * segs;
  const idx = Math.min(segs - 1, Math.floor(f));
  const t = f - idx;
  const p0 = keyframes[Math.max(0, idx - 1)];
  const p1 = keyframes[idx];
  const p2 = keyframes[Math.min(segs, idx + 1)];
  const p3 = keyframes[Math.min(segs, idx + 2)];
  const cr = (a, b, c, d) =>
    a.map((_, k) => {
      const t2 = t * t, t3 = t2 * t;
      return 0.5 * (
        2 * b[k] +
        (-a[k] + c[k]) * t +
        (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t2 +
        (-a[k] + 3 * b[k] - 3 * c[k] + d[k]) * t3
      );
    });
  return {
    position: cr(p0.position, p1.position, p2.position, p3.position),
    target: cr(p0.target, p1.target, p2.target, p3.target)
  };
}

function fallbackTonemapRgba(hdr, width, height, exposure) {
  const n = width * height;
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const x = Math.max(0, (hdr[i * 3 + c] || 0) * exposure);
      out[i * 4 + c] = Math.round(255 * Math.pow(x / (1 + x), 1 / 2.2));
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

async function setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, lightingOverride = null) {
  await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
  await adapter.ready(session);
  await adapter.configure(session, caseDef);
  await adapter.step(session, 2, 0);
  const lighting = lightingOverride ?? caseDef.lighting;
  if (lighting) await adapter.setLighting(session, lighting);
  await adapter.setDynamics(session, dynamicsPatch);
  const w = await adapter.waitForFrames(session);
  if (!w.ready) throw new Error("renderer produced no frame after scene setup");
  await waitWorldSdfQuiet(session, adapter);
}

async function waitPreparedAtFrozenTime(session, adapter, { timeoutMs = 20_000 } = {}) {
  const startCount = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await adapter.step(session, 1, 0);
    const ready = await session.page.evaluate((prev) => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      return !!r?.inspectAuditProducts?.() && (r._defaultViewState?.frameCount ?? 0) > prev;
    }, startCount);
    if (ready) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`video-parity: renderer did not produce prepared audit products within ${timeoutMs} ms at frozen time`);
}

async function lockSharedDisplayTransform(session) {
  // Ensure auto-exposure does not drift independently between Pass 1 (Live FSR3/TAA) and Pass 2 (T2 Reference).
  const locked = await session.page.evaluate(() => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (!r) return null;
    if (r.autoExposureEnabled) {
      const cur = typeof r.fixedExposure === "number" && r.fixedExposure > 0 ? r.fixedExposure : 1.0;
      r.setAutoExposure?.(false, cur);
    }
    return true;
  });
  try {
    const state = await captureDisplayState(session);
    const view = await engineDisplayTransform(REPO_ROOT, state);
    return { mode: "engine-lut", info: view.info, apply: (hdr, w, h) => view.apply(hdr, w, h), locked };
  } catch {
    const ch = await captureChannels(session, ["linear_hdr"], { float32: false });
    const exp = referenceExposure(pick(ch.linear_hdr, [0, 1, 2]));
    return { mode: "reinhard-fallback", info: { exposure: exp, toneMapping: "reinhard-srgb" }, apply: (hdr, w, h) => fallbackTonemapRgba(hdr, w, h, exp), locked };
  }
}

async function main() {
  const args = parseVideoArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8"));
  const py = manifest.pythonAudit;
  if (!py?.ready || !existsSync(py.exe)) throw new Error("pythonAudit not ready in .local/tools/toolchain-manifest.json");

  if (args.metricsOnly) {
    const r = spawnSync(py.exe, [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), args.metricsOnly], {
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" },
      stdio: "inherit"
    });
    process.exitCode = r.status ?? 1;
    return;
  }

  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const registry = JSON.parse(readFileSync(resolve(REPO_ROOT, "tools/diagnostics/knobs/registry.json"), "utf8"));
  const t2 = t2Set(registry);
  const dynamicsPatch = resolveDynamicsPatch(args.dynamics);
  const dt = 1 / args.fps;

  const defaultPoseList = args.poses ?? (caseDef.compare?.poses?.slice(0, 2) ?? caseDef.poses.slice(0, 2).map((p) => p.id));
  const poseDefs = defaultPoseList.map((id) => {
    const p = caseDef.poses.find((x) => x.id === id);
    if (!p) throw new Error(`unknown pose '${id}' in ${args.caseId}`);
    return p;
  });

  const outRoot = args.outDir ?? resolve(REPO_ROOT, ".local/diagnostics", `video-${stamp()}`);
  const framesDir = join(outRoot, "frames");
  mkdirSync(framesDir, { recursive: true });

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "diagnostics-video-parity", waitMs: 120_000 });
  let session;
  const cyclesQueue = [];
  let cachedSkyBake = null;
  let summary;
  try {
    session = await openSession({ viewport: caseDef.viewport ?? [1920, 1080] });

    // Resolve world-space camera keyframes once on the live scene.
    await setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, args.lighting);
    const keyframes = [];
    for (const p of poseDefs) {
      const resolved = await adapter.setPose(session, p);
      keyframes.push({ id: p.id, position: resolved.position, target: resolved.target });
    }

    // ---- Pass 1: Production continuous real-time sequence at requested renderScale (e.g. 0.67x FSR3 or 1.0x TAA) ----
    await setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, args.lighting);
    const cam0 = evaluateCameraTrajectory(keyframes, 0, args.frames);
    await adapter.setPose(session, cam0);
    await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
    const liveHdrChannel = args.domain === "taa-output" ? "post_taa_hdr" : "linear_hdr";
    await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: true });
    if (args.domain === "taa-output") {
      const st = await session.ecp("visual", "set_capture_taps", { taps: ["taa.output"] });
      if (!st.armed) throw new Error("video-parity: taa.output tap could not be armed");
    }
    // Wait for async extent/upscale pipeline preparation (e.g. 0.67x FSR3/TSR) at dt=0 before warm-up frames.
    await waitPreparedAtFrozenTime(session, adapter);
    await adapter.step(session, args.warmFrames, 0); // converge GI & history at t = 0 without advancing dynamic clock
    const display = await lockSharedDisplayTransform(session);

    log("pass1-live", { out: outRoot, frames: args.frames, fps: args.fps, renderScale: args.renderScale, domain: args.domain, dynamics: dynamicsPatch });
    const liveSeq = [];
    let outW = 0, outH = 0, internalW = 0, internalH = 0;
    const scaleTimeline = [];
    for (let f = 0; f < args.frames; f++) {
      if (args.renderScaleSwitch) {
        const third = Math.max(1, Math.floor(args.frames / 3));
        const targetScale = f < third ? 1.0 : f < third * 2 ? 0.67 : 1.0;
        const prevScale = scaleTimeline.length ? scaleTimeline[scaleTimeline.length - 1] : args.renderScale;
        if (Math.abs(targetScale - prevScale) > 1e-4) {
          await session.ecp("perf", "set_effects", { renderScale: targetScale, temporal: true });
          await waitPreparedAtFrozenTime(session, adapter);
        }
        scaleTimeline.push(targetScale);
      }
      const cam = evaluateCameraTrajectory(keyframes, f, args.frames);
      await session.page.evaluate(({ hook, pos, tgt, cut }) => {
        globalThis[hook].setCamera(pos, tgt, cut);
      }, { hook: caseDef.adapter === "lighting-parity" ? "parityLab" : "giLab", pos: cam.position, tgt: cam.target, cut: false });
      await adapter.step(session, 1, dt);
      const ch = await captureChannels(session, [liveHdrChannel, "depth_linear", "velocity"], { float32: false });
      const liveHdr = ch[liveHdrChannel];
      if (!liveHdr?.available) throw new Error(`video-parity: channel ${liveHdrChannel} unavailable (${liveHdr?.reason ?? "unknown"})`);
      outW = liveHdr.width;
      outH = liveHdr.height;
      internalW = ch.depth_linear.width;
      internalH = ch.depth_linear.height;
      const hdr = pick(liveHdr, [0, 1, 2]);
      const dist = resamplePlane(pick(ch.depth_linear, [0]), internalW, internalH, outW, outH, 1);
      const velocity = ch.velocity?.available
        ? resamplePlane(pick(ch.velocity, [0, 1]), ch.velocity.width, ch.velocity.height, outW, outH, 2, {
            scaleValues: [outW / ch.velocity.width, outH / ch.velocity.height]
          })
        : null;
      const tag = String(f).padStart(3, "0");
      writeFileSync(join(framesDir, `f${tag}_engine.png`), encodePng(outW, outH, display.apply(hdr, outW, outH)));
      liveSeq.push({ frame: f, hdr, dist, velocity });
    }
    if (args.domain === "taa-output") {
      await session.ecp("visual", "clear_capture_taps", {});
    }
    const liveShimmer = detectMotionShimmer({ width: outW, height: outH, frames: liveSeq });

    // ---- Pass 2: Deterministic replay at Native 1.0x + T2 zero-amortization + frozen-time (dt=0) SSAA per frame ----
    await setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, args.lighting);
    await session.ecp("perf", "set_effects", { renderScale: 1.0, temporal: true });
    await setT2(session, t2, true);
    await adapter.setPose(session, cam0);
    await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
    await waitPreparedAtFrozenTime(session, adapter);
    await adapter.step(session, args.warmFrames, 0);
    // A3: T2 is a reference only after it reached a steady state at frozen time (variants live, no TAA restart).
    const t2Settle = await settleT2(session, adapter);
    log("pass2-t2-reference", { t2Samples: args.t2Samples, cyclesEvery: args.cyclesEvery, t2Settled: t2Settle.settled, t2SettleFrames: t2Settle.frames });
    if (!t2Settle.settled) throw new Error(`T2 reference did not settle within ${t2Settle.frames} frozen frames: not a qualified reference`);
    const perFrameSharpness = [];
    const refSeq = [];
    for (let f = 0; f < args.frames; f++) {
      const cam = evaluateCameraTrajectory(keyframes, f, args.frames);
      await session.page.evaluate(({ hook, pos, tgt }) => {
        globalThis[hook].setCamera(pos, tgt, false);
      }, { hook: caseDef.adapter === "lighting-parity" ? "parityLab" : "giLab", pos: cam.position, tgt: cam.target });
      // Advance simulation by exactly 1 tick (dt = 1/fps) to match Pass 1's dynamic world state at frame f,
      // then accumulate `t2Samples` jittered frames at frozen time (dt = 0) to eliminate temporal lag & aliasing.
      await adapter.step(session, 1, dt);
      // A3: average the jittered reconstruction INPUT (taa.input tap) at frozen time instead of the TAA output, so
      // the reference carries no history from frame f-1 (plan V2 §2.2 step 5; was temporal:true + linear_hdr).
      const acc = await accumulate(session, adapter, { pre_taa_hdr: [0, 1, 2] }, { frames: args.t2Samples, float32: false });
      const refHdr = acc.mean.pre_taa_hdr;
      const tag = String(f).padStart(3, "0");
      writeFileSync(join(framesDir, `f${tag}_ref.png`), encodePng(outW, outH, display.apply(refHdr, outW, outH)));
      refSeq.push({ frame: f, hdr: refHdr, dist: liveSeq[f].dist, velocity: liveSeq[f].velocity });

      const { band, maxVelocityPx } = disocclusionBand(outW, outH, liveSeq[f].dist, liveSeq[f].velocity);
      const sh = detectSharpness({ width: outW, height: outH, live: liveSeq[f].hdr, settled: refHdr, band });
      perFrameSharpness.push({
        frame: f,
        maxVelocityPx,
        sharpRatioMedian: sh.metrics.sharpRatioMedian,
        sharpRatioP10: sh.metrics.sharpRatioP10
      });

      if (args.cyclesEvery > 0 && f % args.cyclesEvery === 0) {
        const ch = await captureChannels(session, ["depth_linear"], { float32: false });
        const exported = await exportSceneForCycles(session, { environmentRadiance: caseDef.t1?.environmentRadiance ?? null });
        let environmentMap = null;
        if (exported.desc.environment?.source === "physical" || caseDef.compare?.sky) {
          if (!cachedSkyBake) {
            const s = await session.ecp("visual", "bake_sky_equirect", {
              width: caseDef.compare?.skyWidth ?? 1024,
              height: caseDef.compare?.skyHeight ?? 512
            });
            const b = Buffer.from(s.rgbBase64, "base64");
            cachedSkyBake = {
              source: s.source,
              groundSunIrradiance: s.groundSunIrradiance ? [...s.groundSunIrradiance] : null,
              map: { width: s.width, height: s.height, data: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice() }
            };
          }
          environmentMap = cachedSkyBake.map;
          if (cachedSkyBake.source === "physical" && exported.desc.sun?.enabled && cachedSkyBake.groundSunIrradiance) {
            exported.desc.sun.irradiance = [...cachedSkyBake.groundSunIrradiance];
          }
        }
        cyclesQueue.push({ frame: f, tag, camera: ch.depth_linear.meta.camera, exported, environmentMap });
      }
    }
    await setT2(session, t2, false);
    const refShimmer = detectMotionShimmer({ width: outW, height: outH, frames: refSeq });

    await session.close().catch(() => {});
    session = null;

    // Optional Phase 3: Render T1 Cycles instant-shutter (factory use_motion_blur=False) keyframes / full 60 FPS
    // sequence after browser closes (host RAM safety). Supports multi-seed linear ensemble for self-noise >= 9.7 JOD.
    const cyclesAnchors = [];
    for (const item of cyclesQueue) {
      const baseOpts = {
        samples: args.cyclesSamples,
        ...(args.cyclesJudge ? { judge: true, denoise: false, caustics: true, filterGlossy: 0 } : {})
      };
      if (args.cyclesSeedCount >= 2) {
        const seedRuns = [];
        let failed = null;
        for (let s = 0; s < args.cyclesSeedCount; s++) {
          const r = renderT1({
            repoRoot: REPO_ROOT,
            desc: item.exported.desc,
            geom: item.exported.geom,
            textures: item.exported.textures,
            environmentMap: item.environmentMap ?? null,
            camera: item.camera,
            width: outW,
            height: outH,
            options: { ...baseOpts, seed: s, skipSunRender: s > 0 }
          });
          if (r.status !== "VALID") {
            failed = r.reason;
            break;
          }
          seedRuns.push(r);
        }
        if (failed) {
          cyclesAnchors.push({ frame: item.frame, tag: item.tag, error: failed });
        } else {
          const ens = combineT1SeedEnsemble(seedRuns, { hash: false, planes: ["main.combined"] });
          if (ens.status !== "VALID") {
            cyclesAnchors.push({ frame: item.frame, tag: item.tag, error: ens.reason });
          } else {
            writeFileSync(join(framesDir, `f${item.tag}_cycles.png`), encodePng(outW, outH, display.apply(ens.main.combined, outW, outH)));
            if (ens.halfA && ens.halfB) {
              writeFileSync(join(framesDir, `f${item.tag}_cyclesA.png`), encodePng(outW, outH, display.apply(ens.halfA, outW, outH)));
              writeFileSync(join(framesDir, `f${item.tag}_cyclesB.png`), encodePng(outW, outH, display.apply(ens.halfB, outW, outH)));
            }
            cyclesAnchors.push({
              frame: item.frame,
              tag: item.tag,
              seedCount: args.cyclesSeedCount,
              cachedSeeds: seedRuns.filter((x) => x.cached).length,
              dirs: seedRuns.map((x) => x.dir)
            });
          }
        }
      } else {
        const r = renderT1({
          repoRoot: REPO_ROOT,
          desc: item.exported.desc,
          geom: item.exported.geom,
          textures: item.exported.textures,
          environmentMap: item.environmentMap ?? null,
          camera: item.camera,
          width: outW,
          height: outH,
          options: baseOpts
        });
        if (r.status === "VALID") {
          const cycHdr = loadT1(r.dir).main.combined;
          writeFileSync(join(framesDir, `f${item.tag}_cycles.png`), encodePng(outW, outH, display.apply(cycHdr, outW, outH)));
          cyclesAnchors.push({ frame: item.frame, tag: item.tag, cached: r.cached, dir: r.dir });
        } else {
          cyclesAnchors.push({ frame: item.frame, tag: item.tag, error: r.reason });
        }
      }
    }

    summary = {
      protocol: "eengine-video-parity-v1",
      caseId: args.caseId,
      keyframes,
      dynamics: dynamicsPatch,
      fps: args.fps,
      frames: args.frames,
      renderScale: args.renderScale,
      ...(args.renderScaleSwitch ? { renderScaleSwitch: true, scaleTimeline } : {}),
      domain: args.domain,
      instantShutter: true,
      useMotionBlur: false,
      cyclesSamples: args.cyclesEvery > 0 ? args.cyclesSamples : 0,
      cyclesSeedCount: args.cyclesEvery > 0 ? args.cyclesSeedCount : 0,
      outputResolution: [outW, outH],
      internalResolution: [internalW, internalH],
      t2Samples: args.t2Samples,
      display: { mode: display.mode, ...display.info },
      motionShimmer: {
        engine: liveShimmer.metrics,
        reference: refShimmer.metrics,
        excessLog2Rms: +(liveShimmer.metrics.shimmerLog2Rms - refShimmer.metrics.shimmerLog2Rms).toFixed(4),
        excessSignFlipRate: +(liveShimmer.metrics.signFlipRate - refShimmer.metrics.signFlipRate).toFixed(4)
      },
      sharpnessTimeline: perFrameSharpness,
      cyclesAnchors
    };
    writeFileSync(join(outRoot, "video-summary.json"), JSON.stringify(summary, null, 2));
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }

  const r = spawnSync(py.exe, [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), outRoot], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" },
    stdio: "inherit"
  });
  if (r.status !== 0) process.exitCode = r.status === 2 ? 2 : 1; // 2 = INVALID (viewing geometry)
  log("done", { out: outRoot, page: join(outRoot, "video-ab.html") });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
}
