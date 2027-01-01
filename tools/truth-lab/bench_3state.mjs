/**
 * Independent 3-State Native 1080p Performance Baseline (F0 / Static / Continuous Camera Motion).
 *
 * Strictly pure production shaders (no lightingTerms, no capture overrides), native DPR 1,
 * full GPU timestamp breakdown per state so static-only tile-hold caches cannot mask real cost.
 *
 * Usage:
 *   node tools/truth-lab/bench_3state.mjs --out .local/validation/truth-lab/baseline-3state [--scenes atrium,classroom,barcelona,lone-monk]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { beginEvidence, endEvidence, claimFreshDirectory, sceneInput, runtimeEvidence, validatePerfCapture } from "./evidence.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const imp = (p) => import(pathToFileURL(resolve(REPO, p)).href);
const { openSession } = await imp("tools/diagnostics/browser/session.mjs");
const { acquireGpuLock } = await imp("tools/ecp/gpu-lock.mjs");

function parseArgs(argv) {
  const out = { out: null, scenes: ["atrium", "classroom", "barcelona", "lone-monk"], captureColor:false, postGpuTrace:false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") out.out = argv[++i];
    else if (argv[i] === "--scenes") out.scenes = argv[++i].split(",");
    else if (argv[i] === "--capture-color") out.captureColor = true;
    else if (argv[i] === "--post-gpu-trace") out.postGpuTrace = true;
  }
  if (!out.out) throw new Error("Required: --out <dir>");
  return out;
}

const CAMS = { classroom: "renderCam", barcelona: "Camera", "lone-monk": "cam.001" };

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
      const materialCompleted = r.sceneRefinementEvidence(b.scene)?.firstCompletedAtMs != null;
      const transport = r.transportAvailability(b.scene);
      if (transport.missing.length) throw new Error("EEngine transport unavailable: " + transport.missing.join(", "));
      const demo = globalThis.blenderDemo?.report?.();
      const ready =
        r.frame_count >= 15 &&
        materialCompleted &&
        !queued &&
        !active &&
        transport.complete;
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

async function waitFrames(page, delta, timeoutMs = 120000) {
  const start = await page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
  const t0 = Date.now();
  for (;;) {
    const f = await page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
    if (f >= start + delta) return f;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFrames timeout at ${f}`);
    await page.waitForTimeout(80);
  }
}

function summarizeCapture(cap) {
  return {
    state: cap.state,
    reasons: cap.reasons,
    hasTimestampQuery: cap.hasTimestampQuery,
    timestampResolution: cap.timestampResolution,
    elapsedMs: cap.elapsedMs,
    warmupFrames: cap.warmupFrames,
    capturedFrames: cap.capturedFrames,
    completeGpuFrames: cap.completeGpuFrames,
    commandMs: cap.gpuCommandMs ?? null,
    productionUnionMs: cap.gpuProductionUnionMs ?? null,
    unattributedMs: cap.gpuUnattributedMs ?? null,
    hostWallMs: cap.hostAttemptWallMs ?? null,
    frameSamples: cap.frameSamples ?? null,
    topScopes: (cap.allScopes ?? cap.topScopes ?? []).slice(0, 60)
  };
}

// Optional bounded non-injected Windows kernel GPU scheduling trace, AFTER all
// ordinary timing intervals. No device/profile settings changed, never stops
// an existing external trace, and does not claim graphics hardware PMU counters.
async function postGpuTrace(session, outDir) {
  if (process.platform !== "win32") return {status:"unsupported",reason:"Windows ETW required"};
  const read = (file, args) => {const r=spawnSync(file,args,{encoding:"utf8",timeout:15000,windowsHide:true});return {status:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error?.message??null};};
  const name=`EEngineGpuObservation-${process.pid}`;
  const trace=join(outDir,"post-gpu-scheduler.etl");
  // Base + profiler + GPU scheduler + present; no stack capture, bounded 64MiB ring.
  const start=read("logman.exe",["start",name,"-p","Microsoft-Windows-DxgKrnl","0x08008003","4","-o",trace,"-f","bincirc","-max","64","-bs","64","-nb","16","64","-ets"]);
  const out={qualification:"untimed post-observation kernel GPU scheduling diagnostic only",startedAt:new Date().toISOString(),trace,name,start,status:"unavailable",telemetry:[]};
  if(start.status!==0)return out;
  try {
    const a=await session.page.evaluate(()=>globalThis.__EENGINE_ECP__.renderer.frame_count);
    for(let i=0;i<4;i++){
      out.telemetry.push({at:new Date().toISOString(),...read("nvidia-smi.exe",["--query-gpu=memory.used,utilization.gpu,utilization.memory,temperature.gpu,clocks.gr,clocks.mem","--format=csv,noheader,nounits"])});
      await session.page.waitForTimeout(500);
    }
    out.frames=[a,await session.page.evaluate(()=>globalThis.__EENGINE_ECP__.renderer.frame_count)];
    out.status="captured";
  } catch(e){out.status="failed";out.error=String(e);}
  finally {out.stop=read("logman.exe",["stop",name,"-ets"]);if(out.stop.status!==0)out.status="stop-unconfirmed";}
  return out;
}
const args = parseArgs(process.argv.slice(2));
const outRoot = resolve(REPO, args.out);
claimFreshDirectory(outRoot);
const evidence = beginEvidence(REPO, args);

const lock = await acquireGpuLock({
  repoRoot: REPO,
  owner: "truth-lab-bench-3state",
  waitMs: 0,
  command: "bench_3state"
});

const summary = { timestamp: new Date().toISOString(), evidence, status: "IN_PROGRESS", scenes: {} };
try {
  for (const id of args.scenes) {
    const outDir = join(outRoot, id);
    mkdirSync(outDir, { recursive: true });
    let route;
    const q = new URLSearchParams({ ecp: "1", renderScale: "1" });
    let size = [1920, 1080];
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
      const ready = await waitReady(session.page, fatalErrors);
      const initialRuntime = await runtimeEvidence(session);
      const input = sceneInput(REPO, id);

      // Record original camera pose for exact restoration and smooth yaw motion.
      const basePose = await session.page.evaluate(() => {
        const cam = globalThis.__EENGINE_ECP__.camera;
        const pos = [cam.position.x, cam.position.y, cam.position.z];
        // Forward is -Z column of world matrix (or -row 2 of view matrix).
        const vm = cam.viewMatrix;
        const fwd = [-vm[2], -vm[6], -vm[10]];
        const target = [pos[0] + fwd[0] * 5, pos[1] + fwd[1] * 5, pos[2] + fwd[2] * 5];
        return { pos, fwd, target, fov: cam.fovDegrees, shift: [cam.shiftX ?? 0, cam.shiftY ?? 0] };
      });

      // 1. STATIC SETTLED (settle 48 frames -> capture 16 frames)
      await waitFrames(session.page, 48);
      const staticCap = await session.ecp("perf", "capture", { frames: 16, warmup: 4, profile: "daily", timeoutMs: 90000 });
      if(args.captureColor) await session.page.locator("canvas").first().screenshot({path:join(outDir,"production-static.png")});

      // 2. CONTINUOUS CAMERA MOTION (smooth 0.6 deg/frame yaw oscillation, cut=false -> capture 20 frames)
      await session.page.evaluate((pose) => {
        let step = 0;
        let active = true;
        window.__TRUTH_STOP_MOTION__ = () => { active = false; };
        const tick = () => {
          if (!active) return;
          step++;
          const ang = Math.sin(step * 0.12) * 0.14; // +/- 8 degrees smooth pan
          const c = Math.cos(ang), s = Math.sin(ang);
          const fx = pose.fwd[0] * c + pose.fwd[2] * s;
          const fy = pose.fwd[1];
          const fz = -pose.fwd[0] * s + pose.fwd[2] * c;
          const t = [pose.pos[0] + fx * 5, pose.pos[1] + fy * 5, pose.pos[2] + fz * 5];
          globalThis.eengineSceneHost.apply({ position: pose.pos, target: t, fov: pose.fov, shift: pose.shift }, false);
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, basePose);
      const motionCap = await session.ecp("perf", "capture", { frames: 20, warmup: 4, profile: "daily", timeoutMs: 120000 });
      await session.page.evaluate((pose) => {
        window.__TRUTH_STOP_MOTION__?.();
        globalThis.eengineSceneHost.apply({ position: pose.pos, target: pose.target, fov: pose.fov, shift: pose.shift }, true);
      }, basePose);

      // 3. Warm in-page GI/temporal reset. Not a cold start or proven exact first frame.
      const beforeResetFrame = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
      const resetReceipt = await session.ecp("visual", "reset_temporal_and_caches", { vsm: false, exposure: false });
      const afterResetFrame = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
      const f0Cap = await session.ecp("perf", "capture", { frames: 8, warmup: 0, profile: "daily", timeoutMs: 120000 });

      const finalRuntime = await runtimeEvidence(session);
      const postProfile = args.postGpuTrace ? await postGpuTrace(session,outDir) : null;
      const errors = [...session.consoleErrors, ...fatalErrors];
      const captureFailures = {
        static: validatePerfCapture(staticCap, 16),
        motion: validatePerfCapture(motionCap, 20),
        f0: validatePerfCapture(f0Cap, 8),
      };
      if (initialRuntime.dpr !== 1 || finalRuntime.dpr !== 1 || initialRuntime.renderScale !== 1 || finalRuntime.renderScale !== 1) errors.push("unexpected effective resolution scale/DPR");
      const result = {
        scene: id,
        evidence,
        input,
        initialRuntime,
        finalRuntime,postProfile,
        route,
        query: q.toString(),
        basePose,
        reset: { kind: "warm-in-page-GI-temporal-reset", vsmRetained: true, exposureRetained: true, beforeResetFrame, afterResetFrame, resetReceipt },
        captureFailures,
        size,
        readyFrame: ready.frame,
        consoleErrors: errors,
        static: summarizeCapture(staticCap),
        motion: summarizeCapture(motionCap),
        f0: summarizeCapture(f0Cap)
      };
      writeFileSync(join(outDir, "bench_3state.json"), JSON.stringify(result, null, 2));
      summary.scenes[id] = result;
      if (errors.length || finalRuntime.deviceLost || Object.values(captureFailures).some(v => v.length)) {
        throw new Error("Unqualified timing observation: " + JSON.stringify({ scene: id, errors, captureFailures }));
      }
      const fmt = (s) => s?.commandMs ? `p50=${s.commandMs.p50.toFixed(2)}ms p95=${s.commandMs.p95.toFixed(2)}ms max=${s.commandMs.max.toFixed(2)}ms` : "n/a";
      console.log(`[3STATE] ${id} (${size[0]}x${size[1]}) | STATIC: ${fmt(result.static)} | MOTION: ${fmt(result.motion)} | F0: ${fmt(result.f0)}`);
      console.log(`  MOTION top5: ${result.motion.topScopes.slice(0, 6).map((x) => `${x.name}=${x.p50Ms.toFixed(2)}ms`).join(", ")}`);
      console.log(`  STATIC top5: ${result.static.topScopes.slice(0, 6).map((x) => `${x.name}=${x.p50Ms.toFixed(2)}ms`).join(", ")}`);
    } finally {
      await session.close();
    }
  }
  summary.status = "OBSERVED";
  console.log("BENCH_3STATE_DONE", outRoot);
} catch (error) {
  summary.status = "FAILED";
  summary.error = String(error.stack ?? error);
  throw error;
} finally {
  try {
    summary.evidence = endEvidence(REPO, evidence);
    if (!summary.evidence.sameSource) summary.status = "SOURCE_CHANGED";
    writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
  } finally {
    lock.release();
  }
}
