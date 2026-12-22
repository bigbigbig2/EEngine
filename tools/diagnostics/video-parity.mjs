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
import { contentHash } from "../../engine/tools/asset-compiler-store.mjs";
import { renderingDependencyHash } from "./lib/evidence-set.mjs";
import { CACHE_PROTOCOL, checkT2Manifest, frameFile, readT2Frame, renderingKeys } from "./lib/reference-cache.mjs";
import { rendererSnapshot } from "./lib/device-calibration.mjs";
import { traceTemporalEvent, saveTemporalReplay } from "./lib/temporal-replay.mjs";
import { resamplePlane, resampleUint32Nearest } from "./lib/resample.mjs";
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
    t2Samples: 16, // integer multiple of Halton periods (8 / 16 / 32) to eliminate fractional-phase bias
    t2PerFrameSettle: 16, // V3: dt=0 frozen frames after stepping dt so GI/SSSR/Fog settle before Halton SSAA
    domain: "post-translucency", // V1 default: "post-translucency" (post_translucency_hdr) | "display" (linear_hdr) | "taa-output" (post_taa_hdr)
    warmFrames: 240,
    cyclesEvery: 0,
    cyclesSamples: 128,
    cyclesSeedCount: 1,
    cyclesJudge: false,
    renderScaleSwitch: false,
    lighting: null,
    outDir: null,
    metricsOnly: null,
    compare1x: null,
    saveT2: null,
    reuseT2: null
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
    else if (a === "--t2-samples") o.t2Samples = Math.max(8, Number(argv[++i]));
    else if (a === "--t2-per-frame-settle") o.t2PerFrameSettle = Math.max(0, Number(argv[++i]));
    else if (a === "--domain") {
      const dom = argv[++i];
      if (dom !== "post-translucency" && dom !== "display" && dom !== "taa-output") {
        throw new Error(`unknown --domain ${dom} (expected post-translucency|display|taa-output)`);
      }
      o.domain = dom;
    }
    else if (a === "--warm-frames") o.warmFrames = Math.max(16, Number(argv[++i]));
    else if (a === "--cycles-every") o.cyclesEvery = Math.max(0, Number(argv[++i]));
    else if (a === "--cycles-samples") o.cyclesSamples = Math.max(16, Number(argv[++i]));
    else if (a === "--cycles-seed-count") o.cyclesSeedCount = Math.max(1, Math.min(8, Number(argv[++i])));
    else if (a === "--build-references") o.buildReferences = true;
    else if (a === "--cycles-judge") o.cyclesJudge = true;
    else if (a === "--render-scale-switch") o.renderScaleSwitch = true;
    else if (a === "--out") o.outDir = resolve(argv[++i]);
    else if (a === "--metrics-only") o.metricsOnly = resolve(argv[++i]);
    else if (a === "--compare-1x") o.compare1x = resolve(argv[++i]);
    else if (a === "--save-t2") o.saveT2 = resolve(argv[++i]);
    else if (a === "--reuse-t2") o.reuseT2 = resolve(argv[++i]);
    else throw new Error(`unknown option ${a}`);
  }
  if (o.saveT2 && o.reuseT2) throw new Error("choose either --save-t2 or --reuse-t2");
  if (o.reuseT2 && o.cyclesEvery > 0) throw new Error("T2 replay cannot generate new Cycles anchors");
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

function encodeMaskRgba(mask, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const v = mask[i] ? 255 : 0;
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

async function lockSharedDisplayTransform(session) {
  // Ensure auto-exposure does not drift independently between Pass 1 (Live TSR/TAA) and Pass 2 (T2 Reference).
  const lockedExposure = await session.page.evaluate(() => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (!r) return 1.0;
    const cur = typeof r.fixedExposure === "number" && r.fixedExposure > 0 ? r.fixedExposure : 1.0;
    if (r.autoExposureEnabled) {
      r.setAutoExposure?.(false, cur);
    }
    return cur;
  });
  try {
    const state = await captureDisplayState(session);
    const view = await engineDisplayTransform(REPO_ROOT, state);
    return { mode: "engine-lut", info: view.info, apply: (hdr, w, h) => view.apply(hdr, w, h), locked: true, lockedExposure };
  } catch {
    const ch = await captureChannels(session, ["linear_hdr"], { float32: false });
    const exp = referenceExposure(pick(ch.linear_hdr, [0, 1, 2]));
    return { mode: "reinhard-fallback", info: { exposure: exp, toneMapping: "reinhard-srgb" }, apply: (hdr, w, h) => fallbackTonemapRgba(hdr, w, h, exp), locked: true, lockedExposure };
  }
}

async function relockExposure(session, lockedExposure) {
  await session.page.evaluate((exp) => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (r && typeof r.setAutoExposure === "function") {
      r.setAutoExposure(false, exp);
    }
  }, lockedExposure);
}

async function main() {
  const args = parseVideoArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8"));
  const py = manifest.pythonAudit;
  if (!py?.ready || !existsSync(py.exe)) throw new Error("pythonAudit not ready in .local/tools/toolchain-manifest.json");

  if (args.metricsOnly) {
    const pyArgs = [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), args.metricsOnly];
    if (args.compare1x) pyArgs.push("--compare-1x", args.compare1x);
    const r = spawnSync(py.exe, pyArgs, {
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

    // ---- Pass 1: Production continuous real-time sequence at requested renderScale (0.67x/1.0x/etc.) ----
    await setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, args.lighting);
    const cam0 = evaluateCameraTrajectory(keyframes, 0, args.frames);
    await adapter.setPose(session, cam0);
    await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
    const usePostTranslucency = args.domain === "post-translucency";
    const liveHdrChannel =
      usePostTranslucency ? "post_translucency_hdr" : args.domain === "taa-output" ? "post_taa_hdr" : "linear_hdr";
    await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: true });
    if (usePostTranslucency) {
      const st = await session.ecp("visual", "set_capture_taps", { taps: ["present.input"] });
      if (!st.armed) throw new Error("video-parity: present.input tap could not be armed");
    } else if (args.domain === "taa-output") {
      const st = await session.ecp("visual", "set_capture_taps", { taps: ["taa.output"] });
      if (!st.armed) throw new Error("video-parity: taa.output tap could not be armed");
    }
    // Wait for async extent/upscale pipeline preparation at dt=0 before warm-up frames.
    await waitPreparedAtFrozenTime(session, adapter);
    await adapter.step(session, args.warmFrames, 0); // converge GI & history at t = 0 without advancing dynamic clock
    const display = await lockSharedDisplayTransform(session);

    log("pass1-live", {
      out: outRoot,
      frames: args.frames,
      fps: args.fps,
      renderScale: args.renderScale,
      domain: args.domain,
      liveHdrChannel,
      lockedExposure: display.lockedExposure,
      dynamics: dynamicsPatch
    });
    const hookName = adapter.hookName ?? (caseDef.adapter === "lighting-parity" ? "parityLab" : "giLab");
    const liveSeq = [];
    const r5TelemetryTimeline = [];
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
      }, { hook: hookName, pos: cam.position, tgt: cam.target, cut: false });
      await adapter.step(session, 1, dt);
      const ch = await captureChannels(session, [liveHdrChannel, "depth_linear", "velocity", "instance_id"], { float32: false });
      const liveHdr = ch[liveHdrChannel];
      if (!liveHdr?.available) throw new Error(`video-parity: channel ${liveHdrChannel} unavailable (${liveHdr?.reason ?? "unknown"})`);
      if (!ch.instance_id?.words || !ch.depth_linear?.available || !ch.velocity?.available || ch.velocity.stride !== 4 ||
          (f > 0 && (liveHdr.width !== outW || liveHdr.height !== outH))) throw new Error("invalid motion support at frame " + f);
      const view = liveHdr.meta.viewFrame;
      const scaleCut = f > 0 && scaleTimeline[f] !== scaleTimeline[f - 1];
      if (!Number.isSafeInteger(view) || (f > 0 && (view <= liveSeq[f - 1].view || (!scaleCut && view !== liveSeq[f - 1].view + 1)))) {
        throw new Error("non-contiguous live view at " + f);
      }
      const r5Tel = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.inspectAuditProducts?.()?.separateTranslucency ?? null);
      if (r5Tel) r5TelemetryTimeline.push({ frame: f, ...r5Tel });
      outW = liveHdr.width;
      outH = liveHdr.height;
      internalW = ch.depth_linear.width;
      internalH = ch.depth_linear.height;
      const hdr = pick(liveHdr, [0, 1, 2]);
      const dist = resamplePlane(pick(ch.depth_linear, [0]), internalW, internalH, outW, outH, 1, { mode: "nearest" });
      const velocity = ch.velocity?.available
        ? resamplePlane(pick(ch.velocity, [0, 1]), ch.velocity.width, ch.velocity.height, outW, outH, 2, {
            mode: "nearest", scaleValues: [outW / ch.velocity.width, outH / ch.velocity.height]
          })
        : null;
      const velocityValid = ch.velocity?.available
        ? resamplePlane(pick(ch.velocity, [2]), ch.velocity.width, ch.velocity.height, outW, outH, 1, { mode: "nearest" })
        : null;
      const instanceId = ch.instance_id?.available
        ? resampleUint32Nearest(ch.instance_id.words, ch.instance_id.width, ch.instance_id.height, outW, outH)
        : null;
      const tag = String(f).padStart(3, "0");
      writeFileSync(join(framesDir, `f${tag}_engine.png`), encodePng(outW, outH, display.apply(hdr, outW, outH)));
      liveSeq.push({ frame: f, view, cut: scaleCut, hdr, dist, velocity, velocityValid, instanceId });
    }
    if (usePostTranslucency || args.domain === "taa-output") {
      await session.ecp("visual", "clear_capture_taps", {});
    }
    const liveShimmer = detectMotionShimmer({ width: outW, height: outH, frames: liveSeq }, { exposure: display.lockedExposure });

    const t2Channel = usePostTranslucency ? "post_translucency_hdr" : "pre_taa_hdr";
    const perFrameSharpness = [];
    const refSeq = [];
    const inputs = {
      scene: { definition: caseDef, poses: poseDefs, lighting: args.lighting },
      implementation: renderingDependencyHash(REPO_ROOT, caseDef.page),
      device: { ...(await session.page.evaluate(rendererSnapshot)), chromeVersion: session.chromeVersion },
      sampling: { warmFrames: args.warmFrames, exposure: display.lockedExposure, fps: args.fps, frames: args.frames },
      trajectory: { keyframes, dynamicsPatch }, output: [outW, outH],
      live: { channel: liveHdrChannel, scale: args.renderScale, scaleTimeline, internal: [internalW, internalH] },
      reference: { t2: JSON.parse(JSON.stringify(t2)), t2Channel, scale: 1, samples: args.t2Samples, settle: args.t2PerFrameSettle },
      display: JSON.parse(JSON.stringify(display.info))
    };
    const keys = renderingKeys(inputs);
    const files = [];
    const reuseMetaPath = args.reuseT2 ? join(args.reuseT2, "t2-meta.json") : null;
    if (args.reuseT2 && (!reuseMetaPath || !existsSync(reuseMetaPath))) {
      throw new Error(`--reuse-t2 missing t2-meta.json in ${args.reuseT2}`);
    }
    if (args.reuseT2) {
      const meta = JSON.parse(readFileSync(reuseMetaPath, "utf8"));
      checkT2Manifest(meta, keys.frozen, args.frames);
      const wantPoses = defaultPoseList.join(",");
      const gotPoses = (meta.poses ?? []).join(",");
      if (
        meta.caseId !== args.caseId ||
        gotPoses !== wantPoses ||
        meta.frames !== args.frames ||
        meta.fps !== args.fps ||
        meta.t2Samples !== args.t2Samples ||
        meta.t2PerFrameSettle !== args.t2PerFrameSettle ||
        meta.domain !== args.domain ||
        meta.width !== outW ||
        meta.height !== outH ||
        JSON.stringify(meta.dynamics) !== JSON.stringify(dynamicsPatch)
      ) {
        throw new Error(`--reuse-t2 metadata mismatch: ${JSON.stringify(meta)}`);
      }
      log("pass2-t2-reuse", { dir: args.reuseT2, frames: args.frames, t2Samples: args.t2Samples, t2Channel });
      for (let f = 0; f < args.frames; f++) {
        const tag = String(f).padStart(3, "0");
        const buf = readT2Frame(args.reuseT2, meta.files[f], outW * outH * 12);
        const refHdr = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
        writeFileSync(join(framesDir, `f${tag}_ref.png`), encodePng(outW, outH, display.apply(refHdr, outW, outH)));
        refSeq.push({ frame: f, cut: liveSeq[f].cut, hdr: refHdr, dist: liveSeq[f].dist, velocity: liveSeq[f].velocity, velocityValid: liveSeq[f].velocityValid, instanceId: liveSeq[f].instanceId });

        const prevFrame = f > 0 ? liveSeq[f - 1] : null;
        const disocc = disocclusionBand(outW, outH, liveSeq[f].dist, liveSeq[f].velocity, {
          prevDist: prevFrame?.dist ?? null,
          currId: liveSeq[f].instanceId ?? null,
          prevId: prevFrame?.instanceId ?? null
        });
        const { band, maxVelocityPx } = disocc;
        writeFileSync(join(framesDir, `f${tag}_disocc.png`), encodePng(outW, outH, encodeMaskRgba(band, outW, outH)));

        const vel = liveSeq[f].velocity;
        let steadyMoveCount = 0;
        const steadyMoveMask = vel ? new Uint8Array(outW * outH) : null;
        if (steadyMoveMask && vel) {
          for (let i = 0; i < outW * outH; i++) {
            if (liveSeq[f].velocityValid?.[i] === 1 && !band[i] && Math.hypot(vel[i * 2], vel[i * 2 + 1]) >= 0.05) {
              steadyMoveMask[i] = 1;
              steadyMoveCount++;
            }
          }
        }
        const sh = detectSharpness({ width: outW, height: outH, live: liveSeq[f].hdr, settled: refHdr, band });
        const shMove =
          f > 0 && !liveSeq[f].cut && steadyMoveMask && steadyMoveCount > 0
            ? detectSharpness({ width: outW, height: outH, live: liveSeq[f].hdr, settled: refHdr, band, includeMask: steadyMoveMask })
            : null;
        perFrameSharpness.push({
          frame: f,
          maxVelocityPx,
          disoccMode: disocc.mode,
          disoccFraction: +(band.reduce((s, v) => s + v, 0) / Math.max(1, outW * outH)).toFixed(5),
          steadyMoveFraction: +(steadyMoveCount / Math.max(1, outW * outH)).toFixed(5),
          sharpRatioMedian: sh.metrics.sharpRatioMedian,
          sharpRatioP10: sh.metrics.sharpRatioP10,
          steadyMoveSharpMedian: shMove?.metrics.sharpRatioMedian ?? null
        });
      }
    } else {
    // ---- Pass 2: Deterministic replay at Native 1.0x + T2 zero-amortization + frozen-time (dt=0) settle & Halton SSAA ----
    await setupDeterministicStart(session, adapter, caseDef, dynamicsPatch, args.lighting);
    await session.ecp("perf", "set_effects", { renderScale: 1.0, temporal: true });
    // V3: re-lock Pass 2 exposure to the exact locked exposure from Pass 1 so auto-exposure never drifts.
    await relockExposure(session, display.lockedExposure);
    await setT2(session, t2, true, { postTranslucency: usePostTranslucency });
    await adapter.setPose(session, cam0);
    await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
    await relockExposure(session, display.lockedExposure);
    await waitPreparedAtFrozenTime(session, adapter);
    await adapter.step(session, args.warmFrames, 0);
    // A3/V3: T2 is a reference only after it reached a steady state at frozen time (variants live, no TAA restart).
    const t2Settle = await settleT2(session, adapter, { postTranslucency: usePostTranslucency });
    log("pass2-t2-reference", {
      t2Samples: args.t2Samples,
      t2PerFrameSettle: args.t2PerFrameSettle,
      t2Channel,
      cyclesEvery: args.cyclesEvery,
      t2Settled: t2Settle.settled,
      t2SettleFrames: t2Settle.frames
    });
    if (!t2Settle.settled) throw new Error(`T2 reference did not settle within ${t2Settle.frames} frozen frames: not a qualified reference`);
    if (args.saveT2) {
      mkdirSync(args.saveT2, { recursive: true });
    }
    for (let f = 0; f < args.frames; f++) {
      const cam = evaluateCameraTrajectory(keyframes, f, args.frames);
      await session.page.evaluate(({ hook, pos, tgt }) => {
        globalThis[hook].setCamera(pos, tgt, false);
      }, { hook: hookName, pos: cam.position, tgt: cam.target });
      // Advance simulation by exactly 1 tick (dt = 1/fps) to match Pass 1's dynamic world state at frame f,
      // then V3: settle GI/SSSR/Fog at frozen time (dt=0) BEFORE averaging integer Halton cycle of t2Channel.
      await adapter.step(session, 1, dt);
      const acc = await accumulate(
        session,
        adapter,
        { [t2Channel]: [0, 1, 2] },
        { frames: args.t2Samples, float32: false, perFrameSettle: args.t2PerFrameSettle }
      );
      const refHdr = acc.mean[t2Channel];
      const tag = String(f).padStart(3, "0");
      if (args.saveT2) {
        const bytes = Buffer.from(refHdr.buffer, refHdr.byteOffset, refHdr.byteLength);
        if (bytes.length !== outW * outH * 12) throw new Error("wrong T2 plane extent");
        files.push({ name: frameFile(f), hash: contentHash(bytes) });
        writeFileSync(join(args.saveT2, frameFile(f)), bytes);
      }
      writeFileSync(join(framesDir, `f${tag}_ref.png`), encodePng(outW, outH, display.apply(refHdr, outW, outH)));
      refSeq.push({ frame: f, cut: liveSeq[f].cut, hdr: refHdr, dist: liveSeq[f].dist, velocity: liveSeq[f].velocity, velocityValid: liveSeq[f].velocityValid, instanceId: liveSeq[f].instanceId });

      // V2: True physical reprojection depth + ID disocclusion mask; moving foreground stays in steady-motion zone!
      const prevFrame = f > 0 ? liveSeq[f - 1] : null;
      const disocc = disocclusionBand(outW, outH, liveSeq[f].dist, liveSeq[f].velocity, {
        prevDist: prevFrame?.dist ?? null,
        currId: liveSeq[f].instanceId ?? null,
        prevId: prevFrame?.instanceId ?? null
      });
      const { band, maxVelocityPx } = disocc;
      writeFileSync(join(framesDir, `f${tag}_disocc.png`), encodePng(outW, outH, encodeMaskRgba(band, outW, outH)));

      // Steady-motion zone mask: non-disoccluded pixels with |v| >= 0.05 px/f (includes moving foreground rigid bodies).
      const vel = liveSeq[f].velocity;
      let steadyMoveCount = 0;
      const steadyMoveMask = vel ? new Uint8Array(outW * outH) : null;
      if (steadyMoveMask && vel) {
        for (let i = 0; i < outW * outH; i++) {
          if (liveSeq[f].velocityValid?.[i] === 1 && !band[i] && Math.hypot(vel[i * 2], vel[i * 2 + 1]) >= 0.05) {
            steadyMoveMask[i] = 1;
            steadyMoveCount++;
          }
        }
      }
      const sh = detectSharpness({ width: outW, height: outH, live: liveSeq[f].hdr, settled: refHdr, band });
      const shMove =
        f > 0 && !liveSeq[f].cut && steadyMoveMask && steadyMoveCount > 0
          ? detectSharpness({ width: outW, height: outH, live: liveSeq[f].hdr, settled: refHdr, band, includeMask: steadyMoveMask })
          : null;
      perFrameSharpness.push({
        frame: f,
        maxVelocityPx,
        disoccMode: disocc.mode,
        disoccFraction: +(band.reduce((s, v) => s + v, 0) / Math.max(1, outW * outH)).toFixed(5),
        steadyMoveFraction: +(steadyMoveCount / Math.max(1, outW * outH)).toFixed(5),
        sharpRatioMedian: sh.metrics.sharpRatioMedian,
        sharpRatioP10: sh.metrics.sharpRatioP10,
        steadyMoveSharpMedian: shMove?.metrics.sharpRatioMedian ?? null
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
    if (args.saveT2) {
      writeFileSync(
        join(args.saveT2, "t2-meta.json"),
        JSON.stringify({
          caseId: args.caseId,
          protocol: CACHE_PROTOCOL, frozen: keys.frozen, files,
          poses: defaultPoseList,
          frames: args.frames,
          fps: args.fps,
          t2Samples: args.t2Samples,
          t2PerFrameSettle: args.t2PerFrameSettle,
          domain: args.domain,
          width: outW,
          height: outH,
          lockedExposure: display.lockedExposure,
          dynamics: dynamicsPatch
        }, null, 2)
      );
    }
    await setT2(session, t2, false, { postTranslucency: usePostTranslucency });
    }
    const difference = (left, right) => Number.isFinite(left) && Number.isFinite(right) ? +(left - right).toFixed(4) : null;
    const refShimmer = detectMotionShimmer({ width: outW, height: outH, frames: refSeq }, { exposure: display.lockedExposure });

    await session.close().catch(() => {});
    session = null;

    // Optional Phase 3: Render T1 Cycles instant-shutter (factory use_motion_blur=False) keyframes / full 60 FPS
    // sequence after browser closes (host RAM safety). Supports multi-seed linear ensemble for self-noise >= 9.7 JOD.
    const cyclesAnchors = [];
    for (const item of cyclesQueue) {
      const baseOpts = {
        allowReferenceBuild: args.buildReferences === true,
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

    const replay = traceTemporalEvent({ width: outW, height: outH, frames: liveSeq, reference: refSeq, fps: args.fps, domain: args.domain });
    saveTemporalReplay(join(outRoot, "event"), { ...replay, keys, caseId: args.caseId, keyframes, event: args.dynamics },
      liveSeq, refSeq, display.lockedExposure);
    summary = {
      temporalEvent: { worst: replay.worst, status: replay.status, rootCause: replay.rootCause, path: "event/index.html" },
      protocol: "eengine-video-parity-v1",
      keys,
      referenceSource: args.reuseT2 ? "verified-replay" : "fresh",
      caseId: args.caseId,
      keyframes,
      referenceDomain: "T2",
      motionSupport: "live-paired-not-independent",
      submittedViews: liveSeq.map(row => row.view),
      cyclesTier: args.cyclesEvery ? (args.cyclesJudge && args.cyclesSamples >= 1024 ? "judge-request" : "iterative") : null,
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
      t2PerFrameSettle: args.t2PerFrameSettle,
      t2Channel,
      liveHdrChannel,
      display: { mode: display.mode, lockedExposure: display.lockedExposure, ...display.info },
      zoneRois: caseDef.zones ?? null,
      r5Telemetry: r5TelemetryTimeline.length
        ? {
            framesObserved: r5TelemetryTimeline.length,
            fallbackAlphaOneFrames: r5TelemetryTimeline.filter((x) => x.frame > 0 && x.alphaBlend >= 0.999 && !x.motionReprojActive).length,
            motionReprojFrames: r5TelemetryTimeline.filter((x) => x.motionReprojActive).length,
            maxAlphaBlend: +Math.max(...r5TelemetryTimeline.map((x) => x.alphaBlend)).toFixed(4),
            timeline: r5TelemetryTimeline
          }
        : null,
      motionShimmer: {
        engine: liveShimmer.metrics,
        reference: refShimmer.metrics,
        excessLog2Rms: difference(liveShimmer.metrics.shimmerLog2Rms, refShimmer.metrics.shimmerLog2Rms),
        excessSignFlipRate: difference(liveShimmer.metrics.signFlipRate, refShimmer.metrics.signFlipRate)
      },
      sharpnessFormula: "linear-sqrt-laplacian",
      sharpnessTimeline: perFrameSharpness,
      cyclesAnchors
    };
    writeFileSync(join(outRoot, "video-summary.json"), JSON.stringify(summary, null, 2));
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }

  const pyArgs = [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), outRoot];
  if (args.compare1x) pyArgs.push("--compare-1x", args.compare1x);
  const r = spawnSync(py.exe, pyArgs, {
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
