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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, waitProductionQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { encodePng } from "./lib/png.mjs";
import { T1_JUDGE, combineT1SeedEnsemble, exportSceneForCycles, loadT1, renderT1 } from "./oracles/t1-cycles/index.mjs";
import { evaluateCameraTrajectory } from "./lib/temporal-replay.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
function releaseTypedBuffer(v) {
  try {
    if (v?.buffer instanceof ArrayBuffer && !v.buffer.detached) v.buffer.transfer(0);
  } catch {}
}
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false, specularRibbonSweep: false };
const W709 = [0.2126, 0.7152, 0.0722];
export const EVENTS = Object.freeze({
  "rigid-body": { kind: "scene", defaultPose: "t1-cornell", dynamics: { ...OFF, movingBox: true }, movedCheck: "bodyMovedEveryFrame" },
  "moving-light": { kind: "scene", defaultPose: "t1-alcove", dynamics: { ...OFF, alcoveLightOrbit: true }, movedCheck: "lightMovedEveryFrame" },
  "mirrored-object": { kind: "scene", defaultPose: "t1-specular-floor", dynamics: { ...OFF, specularRibbonSweep: true }, movedCheck: "bodyMovedEveryFrame" },
  "camera-sweep": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-specular-floor"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-fast-pan": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-alcove"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-orbit": { kind: "camera-orbit", defaultPose: "t1-cornell", dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  "camera-whip": { kind: "camera-spline", defaultPoses: ["t1-cornell", "t1-specular-floor", "t1-alcove"], dynamics: OFF, movedCheck: "cameraMovedEveryFrame" },
  // M0 concurrent 60 FPS dynamic sequence: smooth orbiting camera + moving rigid body + orbiting local light simultaneously.
  "combined-camera-box-light": {
    kind: "camera-orbit-and-scene",
    defaultPose: "t1-cornell",
    dynamics: { ...OFF, movingBox: true, alcoveLightOrbit: true },
    movedCheck: "cameraAndWorldMovedEveryFrame"
  },
  // M2 60 FPS pure direct-lighting & shadow dynamic sequence: sweeping sun + 8 orbiting point/spot + 4 moving rect + fast blockers.
  "direct-shadows-dynamic": {
    kind: "scene",
    defaultPose: "dynamic-all",
    dynamics: { shutterAuto: true, movingBox: true, alcoveLightOrbit: true, specularRibbonSweep: true },
    movedCheck: "worldMovedEveryFrame"
  },
  // M2-F 60 FPS dynamic stress test: large-radius local point/spot/area soft shadows orbiting on pure white matte walls/floor.
  "direct-shadows-local-soft": {
    kind: "scene",
    defaultPose: "white-local-soft",
    dynamics: { ...OFF, alcoveLightOrbit: true },
    movedCheck: "lightMovedEveryFrame"
  },
  // M2-F 60 FPS dynamic stress test: fast-translating skylight shutter + thin baffle slicing oblique sun patch on white wall.
  "direct-shadows-sun-slanted": {
    kind: "scene",
    defaultPose: "white-sun-slanted",
    dynamics: { ...OFF, movingBox: true },
    movedCheck: "bodyMovedEveryFrame"
  },
  // M3 60 FPS diffuse GI & VBAO dynamic sequence: bright-red sliding occlusion door + roof shutter + orbiting local lamp.
  "gi-ao-dynamic": {
    kind: "scene",
    defaultPose: "dynamic-gi",
    dynamics: { shutterAuto: true, movingBox: true, alcoveLightOrbit: true, specularRibbonSweep: false },
    movedCheck: "worldMovedEveryFrame"
  },
  // M4 60 FPS hybrid reflection dynamic sequence #1: low-angle continuous camera glide over full-screen mirror/wet corridor (1.0x & 0.67x).
  "reflections-hall-sweep": {
    kind: "camera-spline",
    defaultPoses: ["overflow-hall", "overflow-hall-end"],
    dynamics: OFF,
    movedCheck: "cameraMovedEveryFrame"
  },
  // M4 60 FPS hybrid reflection dynamic sequence #2: high-speed crossing emissive panel + solid box + toggling lamp in front of mirror/chrome/clearcoat.
  "reflections-dynamic-cross": {
    kind: "scene",
    defaultPose: "dynamic-mirror-cross",
    dynamics: { shutterAuto: false, movingBox: true, alcoveLightOrbit: true, specularRibbonSweep: true },
    movedCheck: "worldMovedEveryFrame"
  },
  // M1-M4 integrated 60 FPS dynamic sequence #1: concurrent louvers + crossing emissive/solid props + orbiting/pulsing MegaLights + spinning kinetic rings.
  "m1-m4-kinetic-all": {
    kind: "scene",
    defaultPose: "atrium-overview",
    dynamics: { shutterAuto: true, movingBox: true, alcoveLightOrbit: true, specularRibbonSweep: true },
    movedCheck: "worldMovedEveryFrame"
  },
  // M1-M4 integrated 60 FPS dynamic sequence #2: low-angle continuous camera glide down the textured marble/mirror gallery corridor.
  "m1-m4-gallery-sweep": {
    kind: "camera-spline",
    defaultPoses: ["gallery-corridor", "gallery-corridor-end"],
    dynamics: OFF,
    movedCheck: "cameraMovedEveryFrame"
  },
  // M5 60 FPS dynamic sequence #1: 24h sunrise -> noon -> dusk -> moonlit night sweep + clear -> thunderstorm -> snowfall evolution.
  "weather-24h-storm-cycle": {
    kind: "scene",
    defaultPose: "weather-24h-storm-cycle",
    dynamics: { shutterAuto: true, movingBox: false, alcoveLightOrbit: false, specularRibbonSweep: false },
    movedCheck: "worldMovedEveryFrame"
  },
  // M5 60 FPS dynamic sequence #2: continuous camera glide through fogged gallery corridor past thin, nested, and thick refractive glass.
  "glass-fog-corridor-sweep": {
    kind: "camera-spline",
    defaultPoses: ["glass-fog-corridor-start", "glass-fog-corridor-end"],
    dynamics: OFF,
    movedCheck: "cameraMovedEveryFrame"
  }
});

export function parseDynamicT1Args(argv) {
  const o = {
    caseId: "pg-seed-gi-lab",
    event: "rigid-body",
    pose: null,
    poses: null,
    motionFrames: 5,
    samples: null,
    reference: false,
    seedCount: 1,
    renderScale: 1.0,
    preTaa: null,
    out: null
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--case") o.caseId = argv[++i];
    else if (argv[i] === "--event") o.event = argv[++i];
    else if (argv[i] === "--pose") o.pose = argv[++i];
    else if (argv[i] === "--poses") o.poses = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--motion-frames") o.motionFrames = Math.max(4, Number(argv[++i]));
    else if (argv[i] === "--samples") o.samples = Number(argv[++i]);
    else if (argv[i] === "--build-references") o.buildReferences = true;
    else if (argv[i] === "--reference" || argv[i] === "--judge") o.reference = true;
    else if (argv[i] === "--seed-count") o.seedCount = Math.max(1, Math.min(32, Number(argv[++i])));
    else if (argv[i] === "--render-scale") o.renderScale = Number(argv[++i]);
    else if (argv[i] === "--pre-taa") o.preTaa = true;
    else if (argv[i] === "--post-taa") o.preTaa = false;
    else if (argv[i] === "--out") o.out = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  const ev = EVENTS[o.event];
  if (!ev) throw new Error(`unknown event ${o.event} (expected: ${Object.keys(EVENTS).join(", ")})`);
  o.samples ??= o.reference ? T1_JUDGE.samples : 128;
  o.pose ??= ev.defaultPose ?? ev.defaultPoses?.[0] ?? "t1-cornell";
  o.poses ??= ev.defaultPoses ?? null;
  return o;
}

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

const metricState = (v, ok) => (typeof v === "number" && Number.isFinite(v) ? (ok(v) ? "PASS" : "FAIL") : "INVALID");

/** Evaluate configured dynamic quality, local-detail, shadow-edge, and temporal-jitter hard gates. */
export function evaluateDynamicGates(video, dynamicThresholds) {
  if (!dynamicThresholds || typeof dynamicThresholds !== "object") {
    return {};
  }
  const out = {};
  const fl = video?.flip ?? {};
  const loc = video?.local ?? {};
  const jit = video?.edgeTemporalJitter ?? {};
  if (dynamicThresholds.videoJodMin !== undefined) {
    out.videoJod = metricState(video?.videoJod?.videoJod, (v) => v >= dynamicThresholds.videoJodMin);
  }
  if (dynamicThresholds.flipMeanMax !== undefined) {
    out.flipMean = metricState(fl.mean, (v) => v <= dynamicThresholds.flipMeanMax);
  }
  if (dynamicThresholds.flipMedianMax !== undefined) {
    out.flipMedian = metricState(fl.median, (v) => v <= dynamicThresholds.flipMedianMax);
  }
  if (dynamicThresholds.flipBelow01Min !== undefined) {
    out.flipBelow01 = metricState(fl.pixelsBelow0_1Mean, (v) => v >= dynamicThresholds.flipBelow01Min);
  }
  if (dynamicThresholds.flipP95Max !== undefined) {
    out.flipP95Max = metricState(loc.flipP95Max ?? fl.flipP95Max, (v) => v <= dynamicThresholds.flipP95Max);
  }
  if (dynamicThresholds.worstFrameWorstRoiMeanMax !== undefined) {
    out.worstFrameWorstRoiMean = metricState(
      loc.worstFrameWorstRoiMean,
      (v) => v <= dynamicThresholds.worstFrameWorstRoiMeanMax
    );
  }
  if (dynamicThresholds.worstFrameEdgeBandMeanMax !== undefined) {
    out.worstFrameEdgeBandMean = metricState(
      loc.worstFrameEdgeBandMean,
      (v) => v <= dynamicThresholds.worstFrameEdgeBandMeanMax
    );
  }
  if (dynamicThresholds.worstFrameEdgeBandP95Max !== undefined) {
    out.worstFrameEdgeBandP95 = metricState(
      loc.worstFrameEdgeBandP95,
      (v) => v <= dynamicThresholds.worstFrameEdgeBandP95Max
    );
  }
  if (dynamicThresholds.edgeJitterRmsMax !== undefined) {
    out.edgeJitterRms = metricState(jit.edgeJitterRms, (v) => v <= dynamicThresholds.edgeJitterRmsMax);
  }
  return out;
}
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
  const args = parseDynamicT1Args(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const pose = caseDef.poses.find((p) => p.id === args.pose) ?? caseDef.poses[0];
  if (!pose) throw new Error(`unknown pose ${args.pose}`);
  const t0 = Date.now();
  const eventDef = EVENTS[args.event];
  const isCameraEvent =
    eventDef.kind === "camera-spline" ||
    eventDef.kind === "camera-orbit" ||
    eventDef.kind === "camera-orbit-and-scene";
  const isCombinedEvent = eventDef.kind === "camera-orbit-and-scene";
  const usePreTaa = args.preTaa ?? Boolean(caseDef.dynamic?.preTaa);
  const outRoot = resolve(REPO_ROOT, ".local/diagnostics", `dynamic-t1-${args.event}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`);
  const framesDir = join(outRoot, "frames");
  mkdirSync(framesDir, { recursive: true });
  const caps = [];
  let display, width, height, camera;
  let hdrChannelUsed = "linear_hdr";
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `a3-dynamic-t1-${args.event}`, waitMs: 120_000 });
  let session;
  let stepped = 0;
  const hookName = adapter.hookName ?? (caseDef.adapter === "lighting-parity" ? "parityLab" : "giLab");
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
    await waitProductionQuiet(session, adapter);
    const isSubScale = Math.abs(args.renderScale - 1.0) > 1e-4;
    const usePreTaaTap = usePreTaa && isSubScale;
    if (usePreTaa) {
      await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: usePreTaaTap });
    } else if (isSubScale) {
      await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: true });
    }
    if (usePreTaa || isSubScale) {
      await adapter.waitForFrames(session);
    }
    let splineKeyframes = null;
    if (eventDef.kind === "camera-spline") {
      splineKeyframes = [];
      for (const pid of args.poses ?? [pose.id]) {
        const pd = caseDef.poses.find((x) => x.id === pid);
        if (!pd) throw new Error(`unknown spline pose ${pid}`);
        const resolved = await adapter.setPose(session, pd);
        splineKeyframes.push({ id: pid, position: resolved.position, target: resolved.target });
      }
      await adapter.setPose(session, splineKeyframes[0]);
    } else if (eventDef.kind === "camera-orbit" || eventDef.kind === "camera-orbit-and-scene") {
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
    // Arm M0 G-6 `present.input` tap (plus `taa.input` when capturing `preTaa` at sub-native scale).
    let g6Armed = false;
    try {
      await session.ecp("visual", "set_capture_taps", {
        taps: usePreTaaTap ? ["taa.input", "present.input"] : ["present.input"]
      });
      g6Armed = true;
    } catch {
      g6Armed = false;
    }
    await adapter.step(session, 2, 0);
    await session.page.evaluate(async () => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      if (typeof r?.waitForPendingPipelines === "function") {
        await r.waitForPendingPipelines();
        r.invalidateTemporalHistory?.();
      }
    });
    await adapter.step(session, pose.settleFrames ?? 160, 1 / 60);
    await session.page.evaluate(() => { const r = globalThis.__EENGINE_ECP__?.renderer; if (r?.autoExposureEnabled) r.setAutoExposure?.(false, r.fixedExposure > 0 ? r.fixedExposure : 1); });
    display = await engineDisplayTransform(REPO_ROOT, await captureDisplayState(session));
    let cachedSkyBake = null;
    const grab = async (label, phase) => {
      // Request only the single needed HDR channel (meta.camera is attached to every channel result);
      // avoids 3x GPU readback + ~66 MB unused depth_linear/linear_hdr base64 CDP payload per frame.
      const primaryCh = usePreTaaTap ? "pre_taa_hdr" : g6Armed ? "post_translucency_hdr" : "linear_hdr";
      let ch = await captureChannels(session, [primaryCh], { float32: false });
      let hdrRec = ch[primaryCh];
      hdrChannelUsed = primaryCh;
      if (!hdrRec?.available && primaryCh !== "post_translucency_hdr" && g6Armed) {
        ch = await captureChannels(session, ["post_translucency_hdr"], { float32: false });
        hdrRec = ch.post_translucency_hdr;
        hdrChannelUsed = "post_translucency_hdr";
      }
      if (!hdrRec?.available && hdrChannelUsed !== "linear_hdr") {
        ch = await captureChannels(session, ["linear_hdr"], { float32: false });
        hdrRec = ch.linear_hdr;
        hdrChannelUsed = "linear_hdr";
      }
      if (!hdrRec?.available) throw new Error(`capture ${label}: no HDR channel available (${hdrRec?.reason ?? "missing"})`);
      const exported = await exportSceneForCycles(session, {
        environmentRadiance: pose.environmentRadiance ?? caseDef.t1?.environmentRadiance ?? null
      });
      let environmentMap = null;
      if (exported.desc.environment?.source !== "authored" && (exported.desc.environment?.source === "physical" || caseDef.compare?.sky)) {
        const sunSig = JSON.stringify(exported.desc.sun ?? null);
        if (!cachedSkyBake || cachedSkyBake.sunSig !== sunSig) {
          const s = await session.ecp("visual", "bake_sky_equirect", {
            width: caseDef.compare?.skyWidth ?? 1024,
            height: caseDef.compare?.skyHeight ?? 512
          });
          const b = Buffer.from(s.rgbBase64, "base64");
          cachedSkyBake = {
            sunSig,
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
      width = hdrRec.width; height = hdrRec.height; camera = hdrRec.meta.camera;
      const geomBytes = bytesOf(exported.geom);
      const geomHash = sha(geomBytes);
      const lightHash = lightHashOf(exported.desc);
      const camHash = cameraSigOf(camera);
      // M0: always bind geom + lights + camera into stateHash regardless of event kind.
      const stateHash = stateHashOf(geomBytes, exported.desc, camHash);
      const pointLightPositions = (exported.desc.pointLights ?? []).map((p) => p.position.map((v) => +v.toFixed(4)));
      caps.push({ label, phase, stepped, engine: pick(hdrRec, [0, 1, 2]), exported, environmentMap, camera, geomHash, lightHash, camHash, stateHash, pointLightPositions });
      log("captured", { event: args.event, label, phase, stepped, hdrChannel: hdrChannelUsed, geomHash: geomHash.slice(0, 12), lightHash: lightHash.slice(0, 12), camHash: camHash.slice(0, 12), ...(args.event === "moving-light" || isCombinedEvent ? { pointLightPositions } : {}) });
    };
    await grab("pre", "before");
    if (isCombinedEvent) {
      await adapter.setDynamics(session, eventDef.dynamics);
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
      await adapter.setDynamics(session, OFF);
      await adapter.step(session, 1, 1 / 60); stepped++;
      await grab("rec0", "recovery");
      await adapter.step(session, 30, 1 / 60); stepped += 30;
      await grab("rec30", "recovered");
    } else if (isCameraEvent) {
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
    if (g6Armed) {
      await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});
    }
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }

  // Cycles phase (no browser; Blender factory startup guarantees instant shutter use_motion_blur=False).
  const baseCyclesOpts = {
    allowReferenceBuild: args.buildReferences === true,
    ...(args.reference ? { ...T1_JUDGE, samples: args.samples } : { samples: args.samples }),
    ...(caseDef.compare?.maxBounces ? { maxBounces: caseDef.compare.maxBounces } : {}),
    ...(caseDef.compare?.directIbl ? { directIbl: true } : {})
  };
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
          options: { ...baseCyclesOpts, seed: s, skipSunRender: s > 0 }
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
      log("cycles", { label: c.label, status: c.t1.status, tier: args.reference ? "judge" : "iterate", seedCount: args.seedCount, cached: c.t1.cached ?? null, reason: c.t1.reason ?? null });
    } else {
      const r = renderT1({ repoRoot: REPO_ROOT, desc: c.exported.desc, geom: c.exported.geom, textures: c.exported.textures, environmentMap: c.environmentMap ?? null, camera: c.camera, width, height, options: { ...baseCyclesOpts, skipSunRender: true } });
      c.t1 = r;
      if (r.status === "VALID") c.cycles = loadT1(r.dir).main.combined;
      log("cycles", { label: c.label, status: r.status, tier: args.reference ? "judge" : "iterate", cached: r.cached ?? null, wallMs: r.wallMs ?? null, reason: r.reason ?? null });
    }
    // Release per-frame exported geometry immediately after Cycles consumes it (environmentMap may be shared across frames).
    releaseTypedBuffer(c.exported?.geom);
    c.exported = null;
  }
  for (const c of caps) {
    releaseTypedBuffer(c.environmentMap?.data);
    c.environmentMap = null;
  }
  const valid = caps.filter((c) => c.cycles);
  const pre = caps.find((c) => c.label === "pre");
  const roiPair = (cur, baseline) => {
    if (!baseline?.cycles || !cur?.cycles) return null;
    const m = new Uint8Array(cur.cycles.length / 3);
    for (let i = 0; i < m.length; i++) {
      const a = lum(cur.cycles, i);
      const b = lum(baseline.cycles, i);
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 0.05 * Math.max(b, 1e-3)) m[i] = 1;
    }
    return m;
  };
  const refStateHashCache = new Map();
  const refStateHash = (ref) => {
    const dir = ref.t1.dir;
    if (!refStateHashCache.has(dir)) {
      const refGeom = readFileSync(join(dir, "scene.bin"));
      const refScene = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
      const camHash = cameraSigOf(refScene.camera);
      refStateHashCache.set(dir, { geomHash: sha(refGeom), lightHash: lightHashOf(refScene), camHash, stateHash: stateHashOf(refGeom, refScene, camHash) });
    }
    return refStateHashCache.get(dir);
  };
  const identity = (eng, ref) => {
    const r = refStateHash(ref);
    return r.geomHash === eng.geomHash && r.lightHash === eng.lightHash && r.camHash === eng.camHash && r.stateHash === eng.stateHash;
  };
  const rows = valid.map((c, idx) => {
    const baseline = isCameraEvent && idx > 0 ? valid[idx - 1] : pre;
    const roi = roiPair(c, baseline);
    const roiPx = roi ? roi.reduce((a, b) => a + b, 0) : 0;
    return {
      label: c.label,
      phase: c.phase,
      identity: identity(c, c),
      ...(args.event === "moving-light" || isCombinedEvent ? { pointLightPositions: c.pointLightPositions } : {}),
      cycles: { cached: c.t1.cached, dir: c.t1.dir, tier: args.reference ? "judge" : "iterate", ...(args.seedCount >= 2 ? { seedCount: args.seedCount } : {}) },
      relErrFrame: relErr(c.engine, c.cycles),
      relErrMotionRoi: roiPx ? relErr(c.engine, c.cycles, roi) : null,
      motionRoiPx: roiPx
    };
  });
  const motion = valid.filter((c) => c.phase === "first-change" || c.phase === "motion");
  const shifted = motion.slice(0, -1).map((c, k) => {
    const next = motion[k + 1];
    const roi = roiPair(next, c);
    const alignedErr = roi ? relErr(c.engine, c.cycles, roi) : rows.find((r) => r.label === c.label)?.relErrMotionRoi ?? null;
    const shiftedErr = roi ? relErr(c.engine, next.cycles, roi) : null;
    return {
      engine: c.label,
      reference: next.label,
      identity: identity(c, next),
      relErrMotionRoi: shiftedErr,
      alignedRelErrMotionRoi: alignedErr,
      shiftedStrictlyWorse:
        typeof shiftedErr === "number" && typeof alignedErr === "number" ? shiftedErr > alignedErr : null
    };
  });
  const moved = isCombinedEvent
    ? new Set(motion.map((c) => c.camHash)).size === motion.length &&
      (new Set(motion.map((c) => c.geomHash)).size === motion.length ||
        new Set(motion.map((c) => c.lightHash)).size === motion.length)
    : isCameraEvent
      ? new Set(motion.map((c) => c.camHash)).size === motion.length
      : eventDef.movedCheck === "lightMovedEveryFrame"
        ? new Set(motion.map((c) => c.lightHash)).size === motion.length
        : eventDef.movedCheck === "worldMovedEveryFrame"
          ? new Set(motion.map((c) => c.geomHash)).size === motion.length ||
            new Set(motion.map((c) => c.lightHash)).size === motion.length
          : new Set(motion.map((c) => c.geomHash)).size === motion.length;
  const comparableShifts = shifted.filter((s) => s.shiftedStrictlyWorse !== null);
  const checks = {
    complete: valid.length === caps.length ? "PASS" : "INVALID",
    identityAligned: rows.every((r) => r.identity) ? "PASS" : "INVALID",
    oneFrameOffsetCaught: shifted.length && shifted.every((s) => !s.identity) ? "PASS" : "FAIL",
    oneFrameOffsetErrorHigher:
      comparableShifts.length > 0 && comparableShifts.every((s) => s.shiftedStrictlyWorse)
        ? "PASS"
        : comparableShifts.length === 0
          ? "UNCOVERED"
          : "FAIL",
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
  // Immediately detach & unmap large float32 frame buffers (~350-700 MiB) back to the OS before spawning video-metrics.py.
  for (const c of caps) {
    releaseTypedBuffer(c.engine);
    releaseTypedBuffer(c.cycles);
    releaseTypedBuffer(c.cyclesHalfA);
    releaseTypedBuffer(c.cyclesHalfB);
    c.engine = null;
    c.cycles = null;
    c.cyclesHalfA = null;
    c.cyclesHalfB = null;
    c.exported = null;
    c.environmentMap = null;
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
    const r = spawnSync(py.exe, [resolve(REPO_ROOT, "tools/diagnostics/video-metrics.py"), outRoot], { encoding: "utf8", env: { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8", PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True" }, timeout: 20 * 60_000 });
    const line = (r.stdout ?? "").split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.stage === "video-metrics");
    video = line
      ? {
          status: "PASS",
          videoJod: line.videoJod,
          flip: line.flip,
          local: line.local ?? null,
          edgeTemporalJitter: line.edgeTemporalJitter ?? null,
          crops1to1: line.crops1to1 ?? null,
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
  const threshPath = resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/thresholds.json`);
  let dynamicThresholds = null;
  if (existsSync(threshPath)) {
    try {
      dynamicThresholds = JSON.parse(readFileSync(threshPath, "utf8"))?.dynamic ?? null;
    } catch {
      dynamicThresholds = null;
    }
  }
  if (video?.status === "PASS" && dynamicThresholds) {
    Object.assign(checks, evaluateDynamicGates(video, dynamicThresholds));
  }

  const status = combine(Object.values(checks).filter((s) => s !== "INFO"));
  const summary = {
    protocol: "eengine-a3-dynamic-t1-v2",
    case: args.caseId,
    event: args.event,
    pose: pose.id,
    ...(args.poses ? { poses: args.poses } : {}),
    hdrChannel: usePreTaa ? `${hdrChannelUsed} (pre-TAA, temporal=false)` : hdrChannelUsed,
    preTaa: usePreTaa,
    tier: args.reference ? "judge" : "iterate",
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
    note: "M0 dynamic T1: supports concurrent camera + rigid-body + dynamic-light 60 FPS sequences, G-6 post-translucency HDR, Judge tier, and strict 1-frame offset error-separation gating"
  };
  const out = args.out ? resolve(args.out) : join(resolve(REPO_ROOT, ".local/validation"), `a3-dynamic-t1-${args.event}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, checks, video, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
