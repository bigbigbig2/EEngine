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
import { beginEvidence, endEvidence, claimFreshDirectory, sceneInput, runtimeEvidence, validatePerfCapture } from "./evidence.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const imp = (p) => import(pathToFileURL(resolve(REPO, p)).href);
const { openSession } = await imp("tools/diagnostics/browser/session.mjs");
const { acquireGpuLock } = await imp("tools/ecp/gpu-lock.mjs");

function parseArgs(argv) {
  const out = { out: null, scenes: ["atrium", "classroom", "barcelona", "lone-monk"], captureColor:false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") out.out = argv[++i];
    else if (argv[i] === "--scenes") out.scenes = argv[++i].split(",");
    else if(argv[i]==="--capture-color")out.captureColor=true;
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
      const bootstrap = r.sceneUsesBootstrapShading(b.scene);
      const gi = r.globalIlluminationEvidence(b.scene);
      const requested = r.globalIlluminationSettings.enabled;
      const demo = globalThis.blenderDemo?.report?.();
      const ready =
        r.frame_count >= 15 &&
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
      // Actual production canvas, on the same fixed camera after timing.
      // A visual observation only, not an independent reference or quality gate.
      if(args.captureColor)await session.page.locator("canvas").first().screenshot({path:join(outDir,"production-static.png")});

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
      // Read actual products only AFTER the timed motion interval. No diagnostic
      // dispatch or readback is part of the 20 ordinary production timings.
      const postMotionWork=await session.page.evaluate(async()=>{
        const e=globalThis.__EENGINE_ECP__,r=e?.renderer,d=r.device,owner=r.worldStates?.get(e.scene)?.gi?.worldField;
        const out={qualification:"separate-post-motion-timing-GPU-snapshot",frame:r.frame_count};
        const copyWords=async(src,size)=>{const b=d.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const enc=d.createCommandEncoder();enc.copyBufferToBuffer(src,0,b,0,size);d.queue.submit([enc.finish()]);await b.mapAsync(GPUMapMode.READ);return Array.from(new Uint32Array(b.getMappedRange()));}finally{if(b.mapState==="mapped")b.unmap();b.destroy();}};
        try{out.angular=await r.globalIlluminationActualAngularWork?.(e.scene);}catch(err){out.angularError=String(err);}
        try{const src=owner?.readResources?.surfaceArena;if(src){const w=await copyWords(src,64);out.source={bytes:src.size,highWater:w[0],free:w[1],generation:w[2],capacityOverflow:w[3],casDeferral:w[4],hashProbeOverflow:w[5],frame:w[6],actualScanSpan:w[7],environmentVersion:w[8],births:w[9],retires:w[10],dirtyDirect:w[11],actualDirectIntegrals:w[12],actualSourceWorldRays:w[13],actualSourceEscapes:w[14],currentPrimaryReuses:w[15]};}
          const native=await owner?.nativeSourceEvidence?.();if(native?.buffer){out.nativeMaterial={status:native.status,capacity:native.capacity,words:await copyWords(native.buffer,native.buffer.size)};}else if(native)out.nativeMaterial=native;
        }catch(err){out.sourceError=String(err);}
        try{const a=r._defaultViewState?.solidGlassRefraction?.accelResource;if(a){const w=await copyWords(a.buffer,a.buffer.size),n=w[1],base=34+Math.ceil(w[0]/4)+Math.ceil(n/4);out.glass={instances:w[0],glassInstances:n,motionCount:w[4],motionUnknown:w[5],records:Array.from({length:n},(_,i)=>{const j=(base+i*6)*4;return {root:w[j],checked:w[j+1],overlapCount:w[j+2],ordinal:w[j+3],actualCap:w[j+15]===1};})};}}catch(err){out.glassError=String(err);}
        return out;
      });
      await session.page.evaluate((pose) => {
        window.__TRUTH_STOP_MOTION__?.();
        globalThis.eengineSceneHost.apply({ position: pose.pos, target: pose.target, fov: pose.fov, shift: pose.shift }, true);
      }, basePose);

      // 3. Warm in-page GI/temporal reset. Not a cold start or proven exact first frame.
      const beforeResetFrame = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
      const resetReceipt = await session.ecp("visual", "reset_temporal_and_caches", { giCache: true, vsm: false, exposure: false });
      const afterResetFrame = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
      const f0Cap = await session.ecp("perf", "capture", { frames: 8, warmup: 0, profile: "daily", timeoutMs: 120000 });

      const finalRuntime = await runtimeEvidence(session);
      const actualAngularWork=await session.page.evaluate(async()=>{const r=globalThis.__EENGINE_ECP__?.renderer;try{return {qualification:"separate-post-timing-actual-GPU-snapshot",frame:r.frame_count,actual:await r.globalIlluminationActualAngularWork?.(globalThis.__EENGINE_ECP__?.scene)}}catch(e){return {qualification:"unavailable",error:String(e)}}});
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
        finalRuntime,actualAngularWork,postMotionWork,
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
