#!/usr/bin/env node
// Dynamic T1 sample (refactoring plan V2 §2.5 "动态 T1", A3 / Q8, Card F moving-light): fixed camera, ONE dynamic
// subject moving (`--event rigid-body` movingBox or `--event moving-light` alcoveLightOrbit), against per-frame
// Cycles references of the same exported world state.
//   node tools/diagnostics/dynamic-t1.mjs [--event rigid-body|moving-light] [--pose t1-cornell|t1-alcove] [--motion-frames 5] [--samples 128] [--out file.json]
// Trajectory fixed before the run: pre (subject parked) -> enable dynamics -> first change frame + consecutive 60 FPS
// frames -> disable -> recovery frame and +30 frames. Every capture records the production linear HDR, the
// camera and the SHA-256 of the exported geometry + lights; Cycles renders run after the browser closes (host RAM).
// Identity: each Cycles directory's scene.bin + scene.json lights must hash to the world state of the paired frame.
// Negative control: pairing every motion frame with the NEXT frame's reference (one-frame offset) must be caught
// by the identity check, and the motion-ROI error of the shifted pairing is reported next to the aligned one.
// The consecutive motion frames go through the real video scorer (video-metrics.py: ColorVideoVDP video mode).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { encodePng } from "./lib/png.mjs";
import { combineT1SeedEnsemble, exportSceneForCycles, loadT1, renderT1 } from "./oracles/t1-cycles/index.mjs";
import { evaluateCameraTrajectory } from "./video-parity.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false, specularRibbonSweep: false };
const W709 = [0.2126, 0.7152, 0.0722];
const EVENTS = Object.freeze({
  "rigid-body": { kind: "scene", defaultPose: "t1-cornell", dynamics: { ...OFF, movingBox: true }, movedCheck: "bodyMovedEveryFrame" },
  "moving-light": { kind: "scene", defaultPose: "t1-alcove", dynamics: { ...OFF, alcoveLightOrbit: true }, movedCheck: "lightMovedEveryFrame" },
  "mirrored-object": { kind: "scene", defaultPose: "t1-specular-floor", dynamics: { ...OFF, specularRibbonSweep: true }, movedCheck: "bodyMovedEveryFrame" },
  "camera-sweep": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-specular-floor"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-fast-pan": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-alcove"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-orbit": { kind: "camera-orbit", defaultPose: "t1-cornell", dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-whip": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-specular-floor", "t1-alcove"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" }
});
const args = (() => {
  const o = {
    caseId: "pg-seed-gi-lab",
    event: "rigid-body",
    pose: null,
    poses: null,
    motionFrames: 5,
    samples: 128,
    seedCount: 1,
    renderScale: 1.0,
    out: null
  };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--case") o.caseId = a[++i];
    else if (a[i] === "--event") o.event = a[++i];
    else if (a[i] === "--pose") o.pose = a[++i];
    else if (a[i] === "--poses") o.poses = a[++i].split(",").filter(Boolean);
    else if (a[i] === "--motion-frames") o.motionFrames = Math.max(4, Number(a[++i]));
    else if (a[i] === "--samples") o.samples = Number(a[++i]);
    else if (a[i] === "--seed-count") o.seedCount = Math.max(1, Math.min(8, Number(a[++i])));
    else if (a[i] === "--render-scale") o.renderScale = Number(a[++i]);
    else if (a[i] === "--out") o.out = a[++i];
    else throw new Error(`unknown option ${a[i]}`);
  }
  const ev = EVENTS[o.event];
  if (!ev) throw new Error(`unknown event ${o.event} (expected: ${Object.keys(EVENTS).join(", ")})`);
  o.pose ??= ev.defaultPose ?? ev.defaultPoses?.[0] ?? "t1-cornell";
  o.poses ??= ev.defaultPoses ?? null;
  return o;
})();

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const bytesOf = (g) => (Buffer.isBuffer(g) ? g : Buffer.from(g.buffer ?? g, g.byteOffset ?? 0, g.byteLength ?? undefined));
const lightsOf = (desc) => ({
  pointLights: desc?.pointLights ?? [],
  spotLights: desc?.spotLights ?? [],
  rectLights: desc?.rectLights ?? [],
  directionalLights: desc?.directionalLights ?? [],
  sun: desc?.sun ?? null
});
const cameraSigOf = (cam) =>
  sha(
    Buffer.from(
      JSON.stringify({
        viewMatrix: Array.from(cam?.viewMatrix ?? []).map((v) => +Number(v).toFixed(5)),
        projectionMatrix: Array.from(cam?.projectionMatrix ?? []).map((v) => +Number(v).toFixed(5)),
        position: Array.from(cam?.position ?? []).map((v) => +Number(v).toFixed(5))
      })
    )
  );
const lightHashOf = (desc) => sha(Buffer.from(JSON.stringify(lightsOf(desc))));
const stateHashOf = (geomBytes, desc, camSig = "") =>
  sha(Buffer.concat([geomBytes, Buffer.from(JSON.stringify(lightsOf(desc))), Buffer.from(camSig)]));
const lum = (v, i) => W709[0] * v[i * 3] + W709[1] * v[i * 3 + 1] + W709[2] * v[i * 3 + 2];

/** Relative mean absolute luminance error of e vs c over pixels in mask (or all finite pixels). */
export function relErr(e, c, mask = null) {
  let d = 0, s = 0, n = 0;
  for (let i = 0; i < c.length / 3; i++) {
    if (mask && !mask[i]) continue;
    const le = lum(e, i), lc = lum(c, i);
    if (!Number.isFinite(le) || !Number.isFinite(lc)) continue;
    d += Math.abs(le - lc); s += lc; n++;
  }
  return n && s > 0 ? +(d / s).toFixed(5) : null;
}

async function main() {
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const pose = caseDef.poses.find((p) => p.id === args.pose);
  if (!pose) throw new Error(`unknown pose ${args.pose}`);
  const t0 = Date.now();
  const eventDef = EVENTS[args.event];
  const isCameraEvent = eventDef.kind === "camera-spline" || eventDef.kind === "camera-orbit";
  const outRoot = resolve(REPO_ROOT, ".local/diagnostics", `dynamic-t1-${args.event}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`);
  const framesDir = join(outRoot, "frames");
  mkdirSync(framesDir, { recursive: true });
  const caps = [];
  let display, width, height, camera;
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `a3-dynamic-t1-${args.event}`, waitMs: 120_000 });
  let session;
  let stepped = 0;
  const hookName = caseDef.adapter === "lighting-parity" ? "parityLab" : "giLab";
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    if (pose.lighting ?? (caseDef.adapter === "gi-lab" ? "authored" : null)) {
      await adapter.setLighting(session, pose.lighting ?? "authored");
    }
    await adapter.setDynamics(session, OFF);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
    await waitWorldSdfQuiet(session, adapter);
    if (Math.abs(args.renderScale - 1.0) > 1e-4) {
      await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: true });
    }
    let splineKeyframes = null;
    if (eventDef.kind === "camera-spline") {
      splineKeyframes = [];
      for (const pid of args.poses ?? [args.pose]) {
        const pd = caseDef.poses.find((x) => x.id === pid);
        if (!pd) throw new Error(`unknown spline pose ${pid}`);
        const resolved = await adapter.setPose(session, pd);
        splineKeyframes.push({ id: pid, position: resolved.position, target: resolved.target });
      }
      await adapter.setPose(session, splineKeyframes[0]);
    } else if (eventDef.kind === "camera-orbit") {
      const baseCam = await adapter.setPose(session, pose);
      const cx = baseCam.target[0], cy = baseCam.target[1], cz = baseCam.target[2];
      const dx = baseCam.position[0] - cx, dy = baseCam.position[1] - cy, dz = baseCam.position[2] - cz;
      const rad = Math.hypot(dx, dz);
      const a0 = Math.atan2(dz, dx);
      splineKeyframes = [0, 1, 2, 3].map((step) => {
        const ang = a0 + (step / 3) * (Math.PI * 0.22);
        return { id: `orbit-${step}`, position: [cx + Math.cos(ang) * rad, cy + dy, cz + Math.sin(ang) * rad], target: [cx, cy, cz] };
      });
      await adapter.setPose(session, splineKeyframes[0]);
    } else {
      await adapter.setPose(session, pose);
    }
    await adapter.step(session, pose.settleFrames ?? 160, 1 / 60);
    await session.page.evaluate(() => { const r = globalThis.__EENGINE_ECP__?.renderer; if (r?.autoExposureEnabled) r.setAutoExposure?.(false, r.fixedExposure > 0 ? r.fixedExposure : 1); });
    display = await engineDisplayTransform(REPO_ROOT, await captureDisplayState(session));
    let cachedSkyBake = null;
    const grab = async (label, phase) => {
      const ch = await captureChannels(session, ["linear_hdr", "depth_linear"], { float32: false });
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
      width = ch.linear_hdr.width; height = ch.linear_hdr.height; camera = ch.depth_linear.meta.camera;
      const geomBytes = bytesOf(exported.geom);
      const geomHash = sha(geomBytes);
      const lightHash = lightHashOf(exported.desc);
      const camHash = cameraSigOf(camera);
      const stateHash = stateHashOf(geomBytes, exported.desc, isCameraEvent ? camHash : "");
      const pointLightPositions = (exported.desc.pointLights ?? []).map((p) => p.position.map((v) => +v.toFixed(4)));
      caps.push({ label, phase, stepped, engine: pick(ch.linear_hdr, [0, 1, 2]), exported, environmentMap, camera, geomHash, lightHash, camHash, stateHash, pointLightPositions });
      log("captured", { event: args.event, label, phase, stepped, geomHash: geomHash.slice(0, 12), lightHash: lightHash.slice(0, 12), camHash: camHash.slice(0, 12), ...(args.event === "moving-light" ? { pointLightPositions } : {}) });
    };
    await grab("pre", "before");
    if (isCameraEvent) {
      // Continuous 60 FPS spline trajectory: move smoothly across motionFrames without camera cuts.
      const totalEval = args.motionFrames + 1;
      for (let k = 0; k < args.motionFrames; k++) {
        const cam = evaluateCameraTrajectory(splineKeyframes, k + 1, totalEval);
        await session.page.evaluate(({ hook, pos, tgt }) => {
          globalThis[hook].setCamera(pos, tgt, false);
        }, { hook: hookName, pos: cam.position, tgt: cam.target });
        await adapter.step(session, 1, 1 / 60);
        stepped++;
        await grab(`m${k}`, k === 0 ? "first-change" : "motion");
      }
      // Return to parked end pose (stop moving) and measure recovery at +0 and +30 frames.
      await adapter.step(session, 1, 1 / 60); stepped++;
      await grab("rec0", "recovery");
      await adapter.step(session, 30, 1 / 60); stepped += 30;
      await grab("rec30", "recovered");
    } else {
      await adapter.setDynamics(session, eventDef.dynamics);
      const w = await adapter.waitForFrames(session);
      stepped += w.stepped ?? 0;
      for (let k = 0; k < args.motionFrames; k++) {
        if (k > 0) { await adapter.step(session, 1, 1 / 60); stepped++; }
        await grab(`m${k}`, k === 0 ? "first-change" : "motion");
      }
      await adapter.setDynamics(session, OFF);
      const w2 = await adapter.waitForFrames(session);
      stepped += w2.stepped ?? 0;
      await grab("rec0", "recovery");
      await adapter.step(session, 30, 1 / 60); stepped += 30;
      await grab("rec30", "recovered");
    }
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }

  // Cycles phase (no browser; Blender factory startup guarantees instant shutter use_motion_blur=False).
  for (const c of caps) {
    if (args.seedCount >= 2) {
      const seedRuns = [];
      let fail = null;
      for (let s = 0; s < args.seedCount; s++) {
        const r = renderT1({
          repoRoot: REPO_ROOT,
          desc: c.exported.desc,
          geom: c.exported.geom,
          textures: c.exported.textures,
          environmentMap: c.environmentMap ?? null,
          camera: c.camera,
          width,
          height,
          options: { samples: args.samples, seed: s, skipSunRender: s > 0 }
        });
        if (r.status !== "VALID") { fail = r; break; }
        seedRuns.push(r);
      }
      if (fail) {
        c.t1 = fail;
      } else {
        const ens = combineT1SeedEnsemble(seedRuns, { hash: false, planes: ["main.combined"] });
        if (ens.status === "VALID") {
          c.t1 = { status: "VALID", dir: seedRuns[0].dir, dirs: seedRuns.map((x) => x.dir), cached: seedRuns.every((x) => x.cached), seedCount: args.seedCount };
          c.cycles = ens.main.combined;
          c.cyclesHalfA = ens.halfA ?? null;
          c.cyclesHalfB = ens.halfB ?? null;
        } else {
          c.t1 = { status: "INVALID", reason: ens.reason };
        }
      }
      log("cycles", { label: c.label, status: c.t1.status, seedCount: args.seedCount, cached: c.t1.cached ?? null, reason: c.t1.reason ?? null });
    } else {
      const r = renderT1({ repoRoot: REPO_ROOT, desc: c.exported.desc, geom: c.exported.geom, textures: c.exported.textures, environmentMap: c.environmentMap ?? null, camera: c.camera, width, height, options: { samples: args.samples } });
      c.t1 = r;
      if (r.status === "VALID") c.cycles = loadT1(r.dir).main.combined;
      log("cycles", { label: c.label, status: r.status, cached: r.cached ?? null, wallMs: r.wallMs ?? null, reason: r.reason ?? null });
    }
  }
  const valid = caps.filter((c) => c.cycles);
  const pre = caps.find((c) => c.label === "pre");
  const roiOf = (c) => {
    if (!pre?.cycles) return null;
    const m = new Uint8Array(c.cycles.length / 3);
    for (let i = 0; i < m.length; i++) { const a = lum(c.cycles, i), b = lum(pre.cycles, i); if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 0.05 * Math.max(b, 1e-3)) m[i] = 1; }
    return m;
  };
  const refStateHashCache = new Map();
  const refStateHash = (ref) => {
    const dir = ref.t1.dir;
    if (!refStateHashCache.has(dir)) {
      const refGeom = readFileSync(join(dir, "scene.bin"));
      const refScene = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
      const camHash = cameraSigOf(refScene.camera);
      refStateHashCache.set(dir, { geomHash: sha(refGeom), lightHash: lightHashOf(refScene), camHash, stateHash: stateHashOf(refGeom, refScene, isCameraEvent ? camHash : "") });
    }
    return refStateHashCache.get(dir);
  };
  const identity = (eng, ref) => {
    const r = refStateHash(ref);
    return r.geomHash === eng.geomHash && r.lightHash === eng.lightHash && (!isCameraEvent || r.camHash === eng.camHash) && r.stateHash === eng.stateHash;
  };
  const rows = valid.map((c) => {
    const roi = roiOf(c);
    const roiPx = roi ? roi.reduce((a, b) => a + b, 0) : 0;
    return {
      label: c.label,
      phase: c.phase,
      identity: identity(c, c),
      ...(args.event === "moving-light" ? { pointLightPositions: c.pointLightPositions } : {}),
      cycles: { cached: c.t1.cached, dir: c.t1.dir, ...(args.seedCount >= 2 ? { seedCount: args.seedCount } : {}) },
      relErrFrame: relErr(c.engine, c.cycles),
      relErrMotionRoi: roiPx ? relErr(c.engine, c.cycles, roi) : null,
      motionRoiPx: roiPx
    };
  });
  const motion = valid.filter((c) => c.phase === "first-change" || c.phase === "motion");
  const shifted = motion.slice(0, -1).map((c, k) => {
    const next = motion[k + 1], roi = roiOf(next);
    return { engine: c.label, reference: next.label, identity: identity(c, next), relErrMotionRoi: roi ? relErr(c.engine, next.cycles, roi) : null, alignedRelErrMotionRoi: rows.find((r) => r.label === c.label)?.relErrMotionRoi ?? null };
  });
  const moved = isCameraEvent
    ? new Set(motion.map((c) => c.camHash)).size === motion.length
    : args.event === "moving-light"
      ? new Set(motion.map((c) => c.lightHash)).size === motion.length
      : new Set(motion.map((c) => c.geomHash)).size === motion.length;
  const checks = {
    complete: valid.length === caps.length ? "PASS" : "INVALID",
    identityAligned: rows.every((r) => r.identity) ? "PASS" : "INVALID",
    oneFrameOffsetCaught: shifted.length && shifted.every((s) => !s.identity) ? "PASS" : "FAIL",
    [eventDef.movedCheck]: moved ? "PASS" : "INVALID",
    parkedFramesShareReference: isCameraEvent
      ? "INFO"
      : caps.filter((c) => c.phase !== "first-change" && c.phase !== "motion").every((c) => c.stateHash === pre.stateHash) ? "PASS" : "INFO"
  };

  // Real video scorer on the consecutive motion frames (engine vs Cycles as the reference), plus pre/rec0 visual anchors.
  motion.forEach((c, f) => {
    const tag = String(f).padStart(3, "0");
    writeFileSync(join(framesDir, `f${tag}_engine.png`), encodePng(width, height, display.apply(c.engine, width, height)));
    writeFileSync(join(framesDir, `f${tag}_ref.png`), encodePng(width, height, display.apply(c.cycles, width, height)));
    if (c.cyclesHalfA && c.cyclesHalfB) {
      writeFileSync(join(framesDir, `f${tag}_cyclesA.png`), encodePng(width, height, display.apply(c.cyclesHalfA, width, height)));
      writeFileSync(join(framesDir, `f${tag}_cyclesB.png`), encodePng(width, height, display.apply(c.cyclesHalfB, width, height)));
    }
  });
  for (const anchor of ["pre", "rec0", "rec30"]) {
    const c = valid.find((x) => x.label === anchor);
    if (!c) continue;
    writeFileSync(join(framesDir, `${anchor}_engine.png`), encodePng(width, height, display.apply(c.engine, width, height)));
    writeFileSync(join(framesDir, `${anchor}_ref.png`), encodePng(width, height, display.apply(c.cycles, width, height)));
  }
  writeFileSync(
    join(outRoot, "video-summary.json"),
    JSON.stringify(
      {
        protocol: "eengine-video-parity-v1",
        caseId: args.caseId,
        event: args.event,
        reference: "T1 Cycles per frame (instant shutter)",
        instantShutter: true,
        useMotionBlur: false,
        samples: args.samples,
        seedCount: args.seedCount,
        frames: motion.length,
        fps: 60,
        renderScale: args.renderScale,
        outputResolution: [width, height],
        internalResolution: [Math.round(width * args.renderScale), Math.round(height * args.renderScale)]
      },
      null,
      2
    )
  );
  let video = null;
  try {
    const py = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8")).pythonAudit;
    const r = spawnSync(py.exe, [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), outRoot], { encoding: "utf8", env: { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" }, timeout: 20 * 60_000 });
    const line = (r.stdout ?? "").split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.stage === "video-metrics");
    video = line
      ? {
          status: "PASS",
          videoJod: line.videoJod,
          flip: line.flip,
          ...(line.cyclesSelfNoise ? { cyclesSelfNoise: line.cyclesSelfNoise } : {})
        }
      : { status: "INVALID", reason: (r.stderr ?? "").split(/\r?\n/).slice(-4).join(" | ") };
  } catch (e) {
    video = { status: "PENDING", reason: String(e?.message ?? e) };
  }
  checks.videoScored = video.status;
  if (args.seedCount >= 2 && video?.cyclesSelfNoise) {
    checks.referenceSelfNoise9_7 = video.cyclesSelfNoise.passes9_7 ? "PASS" : "FAIL";
  }

  const status = combine(Object.values(checks).filter((s) => s !== "INFO"));
  const summary = {
    protocol: "eengine-a3-dynamic-t1-v1",
    case: args.caseId,
    event: args.event,
    pose: args.pose,
    ...(args.poses ? { poses: args.poses } : {}),
    samples: args.samples,
    seedCount: args.seedCount,
    renderScale: args.renderScale,
    instantShutter: true,
    useMotionBlur: false,
    fps: 60,
    resolution: [width, height],
    wallMs: Date.now() - t0,
    status,
    checks,
    rows,
    shifted,
    video,
    out: outRoot,
    note: "engine-vs-Cycles errors are the measured engine gap (reported, not gated by A); multi-seed halfA-vs-halfB videoJod verifies reference self-noise >= 9.7"
  };
  const out = args.out ? resolve(args.out) : join(resolve(REPO_ROOT, ".local/validation"), `a3-dynamic-t1-${args.event}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, checks, video, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(status);
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
