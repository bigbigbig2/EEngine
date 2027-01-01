/**
 * Pose-matched Dynamic Quality & Multi-System Forensic Diagnostic Runner.
 *
 * Unlike static screenshots or raw FPS benchmarks, this suite freezes the render loop
 * deterministically (1 frame at a time, fixed dt = 1/60s) and captures BOTH display PNGs
 * and linear float32 stage-isolated AOVs (`pre_taa_hdr`, `post_taa_hdr`, `sssr_raw`,
 * `indirect_diffuse`, `sun_shadow`, `velocity`, `depth_linear`) at the EXACT SAME target
 * camera pose P_target under:
 *
 *   1. `settled_1x`   : 64-frame settled current engine native 1.0x comparison (not independent optical truth)
 *   2. `motion_1x`    : Continuous 24-frame lateral strafe + yaw pan arriving at P_target (cut=false)
 *   3. `whip_f0/1/3/8`: Fast 40-deg whip-pan / disocclusion / first-reveal + sudden-stop convergence
 *   4. `shimmer_m0/1/2`: 3 consecutive slow-motion frames (0.5 px/frame) for aliasing/crawl/shimmer
 *   5. `obj_motion_1x`: (Atrium) Static camera + 24-frame animated rotating armillary pendulum arriving at animT=2.0
 *   6. `settled_067x` : 64-frame converged 0.67x TSR Super-Resolution at P_target (vs 1.0x oracle)
 *   7. `motion_067x`  : Continuous 24-frame motion at 0.67x TSR Super-Resolution arriving at P_target
 *   8. `obj_motion_067x`: (Atrium) Animated rotating pendulum at 0.67x TSR Super-Resolution
 *   9. `motion_050x`  : (Atrium/Classroom) Continuous 24-frame motion at 0.50x TSR Super-Resolution
 *
 * Usage:
 *   node tools/truth-lab/diagnose_dynamic.mjs --out .local/validation/truth-lab/dynamic-audit [--scenes atrium,classroom,barcelona,lone-monk] [--scales 1,0.67]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beginEvidence, endEvidence, claimFreshDirectory, sceneInput, runtimeEvidence } from "./evidence.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const imp = (p) => import(pathToFileURL(resolve(REPO, p)).href);
const { openSession, captureChannels } = await imp("tools/diagnostics/browser/session.mjs");
const { acquireGpuLock } = await imp("tools/ecp/gpu-lock.mjs");

function parseArgs(argv) {
  const out = {
    out: null,
    scenes: ["atrium", "classroom"],
    scales: [1.0, 0.67],
    includeHalfScale: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.out = argv[++i];
    else if (a === "--scenes") out.scenes = argv[++i].split(",").filter(Boolean);
    else if (a === "--scales") out.scales = argv[++i].split(",").map(Number).filter((x) => Number.isFinite(x) && x > 0);
    else if (a === "--include-half") out.includeHalfScale = true;
  }
  if (!out.out) throw new Error("Required: --out <dir>");
  return out;
}

const CAMS = { classroom: "renderCam", barcelona: "Camera", "lone-monk": "cam.001" };
const FIXED_ANIM_T = 2.0;

async function waitReady(page, fatalErrors, timeoutMs = 240000) {
  const t0 = Date.now();
  for (;;) {
    if (fatalErrors.length > 0) {
      throw new Error("Fatal browser/WebGPU error: " + fatalErrors.slice(0, 4).join(" | "));
    }
    const st = await page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r || !globalThis.eengineSceneHost) return { ready: false, frame: 0 };
      const { queued, active, failed } = r.pipelinePreparationEvidence();
      const bootstrap = r.sceneUsesBootstrapShading(b.scene);
      const gi = r.globalIlluminationEvidence(b.scene);
      const requested = r.globalIlluminationSettings.enabled;
      const demo = globalThis.blenderDemo?.report?.();
      const ready =
        r.frame_count >= 16 &&
        !bootstrap &&
        !queued &&
        !active &&
        (!requested || (gi?.worldReady === true && (gi?.screens ?? 0) > 0 && (gi?.worldUpdates ?? 0) > 0));
      return {
        ready,
        frame: r.frame_count,
        failed,
        gpuErrors: demo?.gpuErrors ?? [],
        demoFailure: demo?.failure ?? null,
        deviceLost: r.deviceLost
      };
    });
    if (st.failed || st.gpuErrors?.length || st.demoFailure || st.deviceLost) {
      throw new Error("Scene failure: " + JSON.stringify(st));
    }
    if (st.ready) return st;
    if (Date.now() - t0 > timeoutMs) throw new Error("Ready timeout: " + JSON.stringify(st));
    await page.waitForTimeout(200);
  }
}

/**
 * Pause automatic RAF rendering and install a deterministic single-frame stepper.
 * While paused, zero background frames execute between camera updates and AOV readback!
 */
async function installDeterministicStepper(page) {
  await page.evaluate(async () => {
    if (!window.__DIAG_ORIG_RAF__) {
      window.__DIAG_ORIG_RAF__ = window.requestAnimationFrame.bind(window);
      window.__DIAG_PAUSED__ = true;
      window.__DIAG_QUEUED_RAFS__ = [];
      window.requestAnimationFrame = (cb) => {
        if (window.__DIAG_PAUSED__) {
          window.__DIAG_QUEUED_RAFS__.push(cb);
          return window.__DIAG_QUEUED_RAFS__.length;
        }
        return window.__DIAG_ORIG_RAF__(cb);
      };
    } else {
      window.__DIAG_PAUSED__ = true;
    }
    const r = globalThis.__EENGINE_ECP__.renderer;
    await r.device.queue.onSubmittedWorkDone();
  });
}

async function stepPoseFrames(page, frames, { hasAnim = false } = {}) {
  return page.evaluate(async ({ list, hasAnim }) => {
    const b = globalThis.__EENGINE_ECP__;
    const r = b.renderer;
    const host = globalThis.eengineSceneHost;
    let stepped = 0;
    for (const f of list) {
      const sample = {
        position: f.pos,
        target: f.target,
        fov: f.fov,
        shift: f.shift,
        ...(hasAnim && f.animT !== undefined ? { animT: f.animT } : {})
      };
      host.apply(sample, Boolean(f.cut));
      const before = r.frameSubmissionEvidence().renderedFrameCount;
      let tries = 0;
      while (r.frameSubmissionEvidence().renderedFrameCount <= before && tries < 8) {
        await new Promise((res) => {
          window.__DIAG_ORIG_RAF__(() => {
            r.render(b.scene, b.camera, 1 / 60);
            res();
          });
        });
        await r.device.queue.onSubmittedWorkDone();
        tries++;
      }
      if (r.frameSubmissionEvidence().renderedFrameCount <= before) {
        throw new Error(`Deterministic render failed to advance produced View from ${before}`);
      }
      stepped++;
    }
    return {
      stepped,
      frameCount: r.frame_count,
      renderedView: r.frameSubmissionEvidence().renderedFrameCount,
      ownerFrame: r.inspectAuditProducts()?.frameIndex ?? null,
      internalScale: r.internal_resolution_scale,
      resolution: r.resolutionEvidence?.() ?? null,
      displayExposure: r.displayExposure,
      autoExposure: r.autoExposureEnabled
    };
  }, { list: frames, hasAnim });
}

function rotateYaw(vec, rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [vec[0] * c + vec[2] * s, vec[1], -vec[0] * s + vec[2] * c];
}

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function makePose(basePose, { strafeM = 0, liftM = 0, yawRad = 0, pitchRad = 0, cut = false, animT = FIXED_ANIM_T } = {}) {
  const fwd0 = basePose.fwd;
  const right0 = norm(cross(fwd0, [0, 1, 0]));
  const pos = [
    basePose.pos[0] + right0[0] * strafeM,
    basePose.pos[1] + liftM,
    basePose.pos[2] + right0[2] * strafeM
  ];
  let fwd = rotateYaw(fwd0, yawRad);
  if (Math.abs(pitchRad) > 1e-6) {
    fwd = norm([fwd[0], fwd[1] + Math.sin(pitchRad), fwd[2]]);
  }
  const target = [pos[0] + fwd[0] * 5, pos[1] + fwd[1] * 5, pos[2] + fwd[2] * 5];
  return { pos, target, fov: basePose.fov, shift: basePose.shift, cut, animT };
}

/**
 * Capture full-res 1920x1080 PNG display + requested linear AOVs cleanly on a paused frame.
 * Reads ONE channel per CDP call (`float32: false`, `maxWidth: 960` -> <=5.5 MB base64/call, <0.2s)
 * so Chrome CDP IPC never stalls on >100 MB payloads, while recording exact native channel sizes!
 */
async function captureSnapshot(session, outDir, tag, channels) {
  const t0 = Date.now();
  const identify = () => session.page.evaluate(() => {
    const r = globalThis.__EENGINE_ECP__.renderer;
    return { global: r.frame_count, rendered: r.frameSubmissionEvidence().renderedFrameCount,
      audit: r.inspectAuditProducts()?.frameIndex ?? null };
  });
  const before = await identify();
  const pngPath = join(outDir, `${tag}.png`);
  await session.page.locator("canvas").first().screenshot({ path: pngPath });
  const meta = { tag, png: `${tag}.png`, frameIdentity: before, channels: {} };
  for (const ch of channels) {
    const res = await session.ecp("visual", "capture_aov_float", {
      channels: [ch],
      float32: ch === "velocity",
      maxWidth: 960,
      includeBinary: true
    });
    const c = res?.channels?.[ch];
    if (!c || !c.available || !c.dataBase64) {
      meta.channels[ch] = { available: false, reason: c?.reason ?? "missing" };
      continue;
    }
    const bytes = Buffer.from(c.dataBase64, "base64");
    let data;
    if (c.dtype === "float16") {
      const half = new Uint16Array(bytes.byteLength / 2);
      new Uint8Array(half.buffer).set(bytes);
      data = new Float32Array(half.length);
      for (let i = 0; i < half.length; i++) {
        const h = half[i];
        const s = h & 0x8000 ? -1 : 1;
        const e = (h >> 10) & 0x1f;
        const f = h & 0x3ff;
        data[i] = e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15);
      }
    } else {
      data = new Float32Array(bytes.byteLength / 4);
      new Uint8Array(data.buffer).set(bytes);
    }
    const stride = data.length / (c.width * c.height);
    if (!Number.isInteger(stride) || stride < 1) throw new Error("Invalid AOV shape: " + ch);
    let nonfinite = 0;
    for (const sample of data) if (!Number.isFinite(sample)) nonfinite++;
    const fname = `${tag}__${ch}.f32`;
    writeFileSync(join(outDir, fname), Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    meta.channels[ch] = {
      available: true,
      file: fname,
      width: c.width,
      height: c.height,
      stride,
      sampleFormat: c.dtype,
      captureFrame: res.frameCount ?? null,
      captureView: res.viewFrame ?? null,
      diagnosticSampleMaxWidth: 960,
      nonfinite,
      colorSpace: c.colorSpace ?? null
    };
  }
  const after = await identify();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Mixed View identities during paused diagnostic: " + tag);
  console.log(`  [SNAP] ${tag} (${channels.length} AOVs) in ${Date.now() - t0}ms`);
  return meta;
}

const args = parseArgs(process.argv.slice(2));
const outRoot = resolve(REPO, args.out);
claimFreshDirectory(outRoot);
const evidence = beginEvidence(REPO, args);

const lock = await acquireGpuLock({
  repoRoot: REPO,
  owner: "truth-lab-diagnose-dynamic",
  waitMs: 0,
  command: "diagnose_dynamic"
});

const fullManifest = { timestamp: new Date().toISOString(), status: "INCOMPLETE", evidence,
  reference: "SAME_ENGINE_SETTLED_NATIVE_NOT_INDEPENDENT_PHYSICAL_TRUTH",
  diagnosticAovMaxWidth: 960, scenes: {} };
const AOV_CORE = ["post_taa_hdr", "pre_taa_hdr", "sssr_raw", "indirect_diffuse", "sun_shadow", "velocity"];
const AOV_HDR_ONLY = ["post_taa_hdr", "pre_taa_hdr", "velocity"];

try {
  for (const id of args.scenes) {
    const sceneDir = join(outRoot, id);
    mkdirSync(sceneDir, { recursive: true });
    const hasAnim = id === "atrium";

    let route;
    let size = [1920, 1080];
    const q = new URLSearchParams({ ecp: "1", renderScale: "1" });
    if (id === "atrium") {
      route = "/modules/hello-standard/index.html";
      q.set("view", "atrium");
    } else {
      route = "/blender-scenes/index.html";
      q.set("scene", id);
      q.set("view", CAMS[id]);
      const info = JSON.parse(readFileSync(resolve(REPO, `.local/assets/blender-${id}/scene-info.json`), "utf8"));
      size = info.resolution;
    }

    const session = await openSession({ viewport: size });
    try {
      const fatalErrors = [];
      session.page.on("console", (m) => {
        if (m.type() === "error" || m.text().includes("GPUPipelineError") || m.text().includes("Error while parsing WGSL") || m.text().includes("WebGPU error")) {
          fatalErrors.push(m.text());
        }
      });
      session.page.on("pageerror", (e) => fatalErrors.push(e.message));

      await session.page.goto(`${session.origin}${route}?${q}`, { waitUntil: "domcontentloaded", timeout: 240000 });
      await waitReady(session.page, fatalErrors);

      // Arm capture taps AND sun_shadow unaliased audit capture BEFORE pausing RAF
      // (EcpAuditReadback awaits 2 RAF ticks the first time sun_shadow capture is armed;
      // ignore "AOV view changed during readback" since the module flag stays armed once set).
      await session.ecp("visual", "set_capture_taps", { taps: ["taa.input", "taa.output", "present.input"] });
      await session.ecp("visual", "capture_aov_float", { channels: ["sun_shadow"], includeBinary: false }).catch(() => {});
      await installDeterministicStepper(session.page);

      // Extract exact base camera pose and lock autoExposure to settled displayExposure so
      // motion vs static comparisons measure real light-transport & TAA error without exposure drift!
      const basePose = await session.page.evaluate(() => {
        const b = globalThis.__EENGINE_ECP__;
        const cam = b.camera;
        const pos = [cam.position.x, cam.position.y, cam.position.z];
        const vm = cam.viewMatrix;
        const fwd = [-vm[2], -vm[6], -vm[10]];
        const target = [pos[0] + fwd[0] * 5, pos[1] + fwd[1] * 5, pos[2] + fwd[2] * 5];
        return { pos, fwd, target, fov: cam.fovDegrees, shift: [cam.shiftX ?? 0, cam.shiftY ?? 0] };
      });

      // Warm up 48 frames at exact base pose & animT=2.0, then lock fixed exposure at actual GPU settled preExposure!
      const settleBaseFrames = Array.from({ length: 48 }, (_, i) =>
        makePose(basePose, { cut: i === 0, animT: FIXED_ANIM_T })
      );
      const warmInfo = await stepPoseFrames(session.page, settleBaseFrames, { hasAnim });
      const expProbe = await session.ecp("visual", "capture_aov_float", { channels: ["post_taa_hdr"], includeBinary: false });
      const lockedExposure = (typeof expProbe?.preExposure === "number" && expProbe.preExposure > 0)
        ? expProbe.preExposure
        : warmInfo.displayExposure;
      await session.page.evaluate((exp) => {
        const r = globalThis.__EENGINE_ECP__.renderer;
        r.setAutoExposure(false, exp);
      }, lockedExposure);
      // 16 more frames at locked exposure for spotless 1.0x reference.
      const settledInfo = await stepPoseFrames(
        session.page,
        Array.from({ length: 16 }, () => makePose(basePose, { cut: false, animT: FIXED_ANIM_T })),
        { hasAnim }
      );
      if (settledInfo.autoExposure !== false) {
        throw new Error(`Failed to lock autoExposure: still ${settledInfo.autoExposure}`);
      }

      const sceneRec = {
        scene: id,
        input: sceneInput(REPO, id),
        runtime: await runtimeEvidence(session),
        size,
        lockedExposure,
        hasAnim,
        consoleErrors: [],
        snapshots: {}
      };

      console.log(`[DIAG] ${id} (${size[0]}x${size[1]}) lockedExp=${lockedExposure.toFixed(4)} scale=${settledInfo.internalScale}`);

      // 1. SETTLED 1.0x GROUND TRUTH AT P_TARGET
      sceneRec.snapshots.settled_1x = {
        state: settledInfo,
        ...(await captureSnapshot(session, sceneDir, "settled_1x", AOV_CORE))
      };

      // 2. CONTINUOUS CAMERA MOTION (24-frame smooth strafe + yaw pan ending at EXACT P_TARGET!)
      // Speed at arrival: ~0.045m/frame lateral + ~0.45 deg/frame yaw (~5-8 px/frame screen motion).
      const motionTraj = [];
      const N_MOT = 24;
      for (let i = 0; i <= N_MOT; i++) {
        const rem = N_MOT - i; // 24 -> 0
        motionTraj.push(
          makePose(basePose, {
            strafeM: -rem * 0.045,
            yawRad: -rem * 0.0075,
            cut: i === 0,
            animT: FIXED_ANIM_T
          })
        );
      }
      const mot1Info = await stepPoseFrames(session.page, motionTraj, { hasAnim });
      sceneRec.snapshots.motion_1x = {
        state: mot1Info,
        ...(await captureSnapshot(session, sceneDir, "motion_1x", AOV_CORE))
      };

      // 3. FAST WHIP-PAN / DISOCCLUSION / FIRST-REVEAL + SUDDEN STOP CONVERGENCE (F+0, F+1, F+3, F+8)
      // Start 36 deg away + 1.2m lateral so huge portions of the scene are OFF-SCREEN before pan!
      const whipTraj = [];
      const N_WHIP = 10;
      for (let i = 0; i <= N_WHIP; i++) {
        const rem = N_WHIP - i;
        whipTraj.push(
          makePose(basePose, {
            strafeM: rem * 0.12,
            yawRad: rem * 0.062, // 35.5 deg over 10 frames (~3.55 deg/frame!)
            cut: i === 0,
            animT: FIXED_ANIM_T
          })
        );
      }
      const whipF0Info = await stepPoseFrames(session.page, whipTraj, { hasAnim });
      sceneRec.snapshots.whip_f0 = {
        state: whipF0Info,
        ...(await captureSnapshot(session, sceneDir, "whip_f0", AOV_CORE))
      };
      const whipF1Info = await stepPoseFrames(session.page, [makePose(basePose, { cut: false, animT: FIXED_ANIM_T })], { hasAnim });
      sceneRec.snapshots.whip_f1 = {
        state: whipF1Info,
        ...(await captureSnapshot(session, sceneDir, "whip_f1", AOV_HDR_ONLY))
      };
      const whipF3Info = await stepPoseFrames(
        session.page,
        Array.from({ length: 2 }, () => makePose(basePose, { cut: false, animT: FIXED_ANIM_T })),
        { hasAnim }
      );
      sceneRec.snapshots.whip_f3 = {
        state: whipF3Info,
        ...(await captureSnapshot(session, sceneDir, "whip_f3", AOV_HDR_ONLY))
      };
      const whipF8Info = await stepPoseFrames(
        session.page,
        Array.from({ length: 5 }, () => makePose(basePose, { cut: false, animT: FIXED_ANIM_T })),
        { hasAnim }
      );
      sceneRec.snapshots.whip_f8 = {
        state: whipF8Info,
        ...(await captureSnapshot(session, sceneDir, "whip_f8", AOV_HDR_ONLY))
      };

      // 4. SLOW-MOTION 3-FRAME SHIMMER / ALIASING / CRAWL SEQUENCE (~0.6 px/frame sub-pixel sweep)
      const slowWarm = [];
      for (let i = 0; i < 12; i++) {
        const rem = 14 - i;
        slowWarm.push(makePose(basePose, { yawRad: -rem * 0.0005, strafeM: -rem * 0.003, cut: i === 0, animT: FIXED_ANIM_T }));
      }
      await stepPoseFrames(session.page, slowWarm, { hasAnim });
      for (let k = 0; k < 3; k++) {
        const rem = 2 - k;
        const stInfo = await stepPoseFrames(
          session.page,
          [makePose(basePose, { yawRad: -rem * 0.0005, strafeM: -rem * 0.003, cut: false, animT: FIXED_ANIM_T })],
          { hasAnim }
        );
        sceneRec.snapshots[`shimmer_1x_f${k}`] = {
          state: stInfo,
          ...(await captureSnapshot(session, sceneDir, `shimmer_1x_f${k}`, AOV_HDR_ONLY))
        };
      }

      // 5. ANIMATED MOVING OBJECT + MOVING MIRROR REFLECTION + MOVING SHADOW (Atrium rotating pendulum!)
      if (hasAnim) {
        const objTraj = [];
        const N_OBJ = 24;
        for (let i = 0; i <= N_OBJ; i++) {
          const rem = N_OBJ - i;
          objTraj.push(
            makePose(basePose, {
              cut: i === 0,
              animT: FIXED_ANIM_T - rem * 0.045 // 1.08s smooth continuous rotation arriving at exact FIXED_ANIM_T!
            })
          );
        }
        const obj1Info = await stepPoseFrames(session.page, objTraj, { hasAnim: true });
        sceneRec.snapshots.obj_motion_1x = {
          state: obj1Info,
          ...(await captureSnapshot(session, sceneDir, "obj_motion_1x", AOV_CORE))
        };
      }

      // 6. TSR SUPER-RESOLUTION SCALES (0.67x, optional 0.50x) -> Static Settled + Continuous Motion + Object Motion!
      const extraScales = args.scales.filter((s) => Math.abs(s - 1.0) > 0.01);
      if (args.includeHalfScale && !extraScales.some((s) => Math.abs(s - 0.5) < 0.01)) {
        extraScales.push(0.5);
      }
      for (const sc of extraScales) {
        const tagScale = String(Math.round(sc * 100)).padStart(3, "0") + "x"; // e.g. 067x, 050x
        await session.ecp("perf", "set_effects", { renderScale: sc });
        // Re-settle 48 frames at exact basePose under TSR upscaling.
        const tsrSettleInfo = await stepPoseFrames(
          session.page,
          Array.from({ length: 48 }, (_, i) => makePose(basePose, { cut: i === 0, animT: FIXED_ANIM_T })),
          { hasAnim }
        );
        console.log(`[DIAG] ${id} TSR ${sc}x actualScale=${tsrSettleInfo.internalScale} res=${JSON.stringify(tsrSettleInfo.resolution)}`);
        sceneRec.snapshots[`settled_${tagScale}`] = {
          state: tsrSettleInfo,
          ...(await captureSnapshot(session, sceneDir, `settled_${tagScale}`, AOV_CORE))
        };

        // Same exact 24-frame continuous camera motion arriving at P_TARGET under TSR!
        const tsrMotInfo = await stepPoseFrames(session.page, motionTraj, { hasAnim });
        sceneRec.snapshots[`motion_${tagScale}`] = {
          state: tsrMotInfo,
          ...(await captureSnapshot(session, sceneDir, `motion_${tagScale}`, AOV_CORE))
        };

        // Slow 3-frame shimmer under TSR 0.67x!
        if (Math.abs(sc - 0.67) < 0.03) {
          await stepPoseFrames(session.page, slowWarm, { hasAnim });
          for (let k = 0; k < 3; k++) {
            const rem = 2 - k;
            const stInfo = await stepPoseFrames(
              session.page,
              [makePose(basePose, { yawRad: -rem * 0.0005, strafeM: -rem * 0.003, cut: false, animT: FIXED_ANIM_T })],
              { hasAnim }
            );
            sceneRec.snapshots[`shimmer_${tagScale}_f${k}`] = {
              state: stInfo,
              ...(await captureSnapshot(session, sceneDir, `shimmer_${tagScale}_f${k}`, AOV_HDR_ONLY))
            };
          }
          if (hasAnim) {
            const objTraj = [];
            for (let i = 0; i <= 24; i++) {
              objTraj.push(makePose(basePose, { cut: i === 0, animT: FIXED_ANIM_T - (24 - i) * 0.045 }));
            }
            const objTsrInfo = await stepPoseFrames(session.page, objTraj, { hasAnim: true });
            sceneRec.snapshots[`obj_motion_${tagScale}`] = {
              state: objTsrInfo,
              ...(await captureSnapshot(session, sceneDir, `obj_motion_${tagScale}`, AOV_CORE))
            };
          }
        }
      }

      sceneRec.consoleErrors = [...session.consoleErrors, ...fatalErrors];
      const invalid = [];
      for (const [tag, snap] of Object.entries(sceneRec.snapshots)) {
        for (const [name, aov] of Object.entries(snap.channels)) {
          if (!aov.available || aov.nonfinite !== 0) invalid.push({ tag, name, ...aov });
        }
      }
      sceneRec.invalidChannels = invalid;
      sceneRec.status = sceneRec.consoleErrors.length || invalid.length ? "INCOMPLETE" : "OBSERVED";
      writeFileSync(join(sceneDir, "manifest.json"), JSON.stringify(sceneRec, null, 2));
      fullManifest.scenes[id] = sceneRec;
      console.log(`[DIAG_DONE] ${id} snapshots=${Object.keys(sceneRec.snapshots).length} errors=${sceneRec.consoleErrors.length}`);
    } finally {
      await session.close();
    }
  }
  fullManifest.evidence = endEvidence(REPO, evidence);
  fullManifest.status = fullManifest.evidence.sameSource && Object.values(fullManifest.scenes).every(s => s.status === "OBSERVED") ? "OBSERVED" : "INCOMPLETE";
  writeFileSync(join(outRoot, "manifest.json"), JSON.stringify(fullManifest, null, 2));
  console.log("DIAGNOSE_DYNAMIC_DONE", fullManifest.status, outRoot);
} catch (error) {
  fullManifest.failure = String(error?.stack ?? error);
  fullManifest.evidence = endEvidence(REPO, evidence);
  writeFileSync(join(outRoot, "manifest.json"), JSON.stringify(fullManifest, null, 2));
  throw error;
} finally {
  lock.release();
}
