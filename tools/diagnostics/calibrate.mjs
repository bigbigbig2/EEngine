#!/usr/bin/env node
/**
 * Unified Whole-Engine Diagnostic, Physical Calibration, Dynamic Sync & Spatial Snapshot Driver.
 *
 * Orchestrates ONE coherent end-to-end workflow reusing existing ECP + Cycles + FLIP/CVVDP + tev EXR + Rerun:
 *   1. Non-invasively arms `visual.set_lighting_terms` + `visual.set_capture_taps` (no temporal reset!)
 *      and captures exact same-frame linear float32 AOVs with 4-class provenance.
 *   2. Optionally renders/reuses exact Cycles 5.3 Full-AOV bundle (including TransmissionColor product,
 *      Volume passes, Environment, Y-up Normal/Position, Euclidean ray distance, verified self-closure,
 *      and optional 0-bounce world-off Direct vs Indirect split).
 *   3. Runs `calibrate-aov.py` (channel-matched metrics: HDR-FLIP/PU21 for radiance, CIEDE2000 for albedo,
 *      degrees for normals, relative meters for depth; Stage A/B/C Energy Closure; 5-mode ROI discovery
 *      with 1:1 native 4-up crops; multi-layer `.exr` for `tev`).
 *   4. Automatically runs `inspect_pixel_pipeline` on every discovered ROI peak pixel (or user pixel),
 *      plus bounded `spatial_snapshot` -> `rerun-bridge.py` -> `.rrd` + Agent spatial analysis JSON.
 *   5. Optional `--debug-views` contact sheet across whole-engine RenderDebugView modes.
 *   6. Optional `--dynamic-frames N` synchronized deterministic camera/sun trajectory with EEngine + Cycles
 *      and `ColorVideoVDP` (JOD + worst-frame heatmap + temporal flicker).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { openSession, captureChannels, REPO_ROOT } from "./browser/session.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(REPO_ROOT, ".local", "tools", "toolchain-manifest.json");
const TOOLCHAIN = fs.existsSync(MANIFEST_PATH) ? JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) : {};
const PYTHON_EXE = TOOLCHAIN.pythonAudit?.exe || "python";
const BLENDER_EXE = TOOLCHAIN.blender?.exe || "blender";

const SCENES = {
  "lone-monk": {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=lone-monk&view=cam.001&fixedExposure=1",
    viewport: [1440, 1080],
    glb: ".local/blender-sources/lone-monk/lone-monk.source.glb",
    sceneInfo: ".local/assets/blender-lone-monk/scene-info.json"
  },
  barcelona: {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=barcelona&view=Camera&fixedExposure=1",
    viewport: [1280, 720],
    glb: ".local/blender-sources/barcelona/barcelona.source.glb",
    sceneInfo: ".local/assets/blender-barcelona/scene-info.json"
  },
  classroom: {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=classroom&view=renderCam&fixedExposure=1",
    viewport: [1920, 1080],
    glb: ".local/blender-sources/classroom/classroom.source.glb",
    sceneInfo: ".local/assets/blender-classroom/scene-info.json"
  },
  sponza: {
    url: "/integrated/sponza/index.html?ecp=1&renderScale=1&view=atrium",
    viewport: [1920, 1080],
    glb: null,
    sceneInfo: null
  }
};

function parseArgs(argv) {
  const get = (k, def = null) => {
    const i = argv.indexOf(k);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
  };
  return {
    scene: get("--scene", "lone-monk"),
    url: get("--url", null),
    width: Number(get("--width", "0")),
    height: Number(get("--height", "0")),
    outDir: get("--out", path.join(REPO_ROOT, ".local", "diagnostics", "calibrate-" + Date.now())),
    refDir: get("--ref-dir", ""),
    renderCycles: argv.includes("--render-cycles"),
    splitDirect: argv.includes("--split-direct"),
    cyclesSamples: Number(get("--cycles-samples", "32")),
    cyclesDirectSamples: Number(get("--cycles-direct-samples", "16")),
    warmup: Number(get("--warmup", "24")),
    debugViews: get("--debug-views", ""),
    spatial: !argv.includes("--no-spatial"),
    dynamicFrames: Number(get("--dynamic-frames", "0")),
    dynamicRadius: Number(get("--dynamic-pan", "0.6")),
    noExr: argv.includes("--no-exr")
  };
}

function checkHostSafety(label) {
  const gpu = execFileSync(
    "nvidia-smi.exe",
    ["--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 5000, windowsHide: true }
  ).trim().split(",").map((s) => Number(s.trim()));
  const freeGB = Number((os.freemem() / 2 ** 30).toFixed(2));
  if (freeGB < 1.8 || gpu[0] > 3800 || gpu[3] > 84) {
    throw new Error(`Resource safety stop at ${label}: freeGB=${freeGB}, gpu=${JSON.stringify(gpu)}`);
  }
  return { label, freeGB, gpu };
}

function sha256File(fp) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(fp, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function expectedCyclesIdentityHash(opts, viewport, glbPath, sceneInfoPath) {
  let cameraView = "default";
  try {
    const si = JSON.parse(fs.readFileSync(sceneInfoPath, "utf8"));
    const activeCam = Array.isArray(si?.cameras)
      ? si.cameras.find((c) => c?.active === true) ?? si.cameras[0]
      : null;
    if (activeCam?.id) cameraView = String(activeCam.id);
    else if (si?.camera?.name) cameraView = String(si.camera.name);
  } catch {
    cameraView = "default";
  }
  const obj = {
    cameraView,
    directSamples: opts.splitDirect ? Math.trunc(Number(opts.cyclesDirectSamples)) : 0,
    exposure: "1.000",
    glbSha256: sha256File(glbPath),
    height: Math.trunc(Number(viewport[1])),
    maxBounces: 8,
    samples: Math.trunc(Number(opts.cyclesSamples)),
    sceneId: String(opts.scene),
    sceneInfoSha256: sha256File(sceneInfoPath),
    seed: 0,
    splitDirect: Boolean(opts.splitDirect),
    width: Math.trunc(Number(viewport[0]))
  };
  const sorted = Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
  const payload = JSON.stringify(sorted);
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function runSubprocess(exe, args, label) {
  const res = spawnSync(exe, args, { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

async function waitPipelinesQuiet(session, consoleErrors, minRenderedDelta = 2, timeoutMs = 45000, requireTerms = false) {
  const start = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frameSubmissionEvidence().renderedFrameCount);
  const deadline = performance.now() + timeoutMs;
  let last = null;
  while (performance.now() < deadline) {
    if (consoleErrors.length > 0) {
      throw new Error(`Page/GPU error while waiting for diagnostic pipeline: ${consoleErrors.slice(-5).join(" | ")}`);
    }
    await session.page.evaluate(async () => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
    });
    last = await session.page.evaluate(() => {
      const r = globalThis.__EENGINE_ECP__.renderer;
      const q = r.pipelinePreparationEvidence();
      const terms = r.inspectAuditProducts?.()?.surface?.deferredLightingAudit?.lightingTerms ?? null;
      return {
        rendered: r.frameSubmissionEvidence().renderedFrameCount,
        queued: q.queued,
        active: q.active,
        failed: q.failed,
        deviceLost: r.deviceLost,
        hasTerms: terms !== null
      };
    });
    if (last.deviceLost || last.failed) throw new Error(`Pipeline compilation failed: ${JSON.stringify(last)}`);
    if (!last.queued && !last.active && last.rendered >= start + minRenderedDelta && (!requireTerms || last.hasTerms)) return last;
    await session.page.waitForTimeout(80);
  }
  throw new Error(`Timed out waiting for lazy diagnostic pipeline compilation: ${JSON.stringify(last)} errors=${JSON.stringify(consoleErrors.slice(-5))}`);
}

async function waitSceneReady(session, warmupFrames, timeoutMs = 180000) {
  const page = session.page;
  let qualified = null;
  const deadline = performance.now() + timeoutMs;
  let last = null;
  while (performance.now() < deadline) {
    last = await page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r) return { rendered: 0 };
      const q = r.pipelinePreparationEvidence();
      const ref = r.sceneRefinementEvidence(b.scene);
      const tr = r.transportAvailability(b.scene);
      return {
        rendered: r.frameSubmissionEvidence().renderedFrameCount,
        materialCompleted: ref?.firstCompletedAtMs != null,
        queued: q.queued,
        active: q.active,
        failed: q.failed,
        deviceLost: r.deviceLost,
        transport: tr
      };
    });
    if (last.deviceLost || last.failed) throw new Error(`Scene preparation failed: ${JSON.stringify(last)}`);
    if (last.transport?.missing?.length) throw new Error(`Transport unavailable: ${last.transport.missing.join("; ")}`);
    const ready = last.rendered >= 4 && last.materialCompleted && !last.queued && !last.active;
    if (!ready) qualified = null;
    else if (qualified === null) qualified = last.rendered;
    if (ready && qualified !== null && last.rendered >= qualified + warmupFrames) return last;
    await page.waitForTimeout(250);
  }
  throw new Error(`Scene readiness timeout: ${JSON.stringify(last)}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = SCENES[opts.scene] ?? { url: opts.url, viewport: [1280, 720], glb: null, sceneInfo: null };
  const url = opts.url || cfg.url;
  if (!url) throw new Error(`Unknown scene '${opts.scene}' and no --url provided`);
  const viewport = [opts.width > 0 ? opts.width : cfg.viewport[0], opts.height > 0 ? opts.height : cfg.viewport[1]];

  const outDir = path.resolve(opts.outDir);
  const engDir = path.join(outDir, "engine_aov");
  fs.mkdirSync(engDir, { recursive: true });

  const hostLog = [checkHostSafety("start")];
  const lock = await acquireGpuLock({
    repoRoot: REPO_ROOT,
    owner: `calibrate-${opts.scene}`,
    waitMs: 0,
    command: `calibrate.mjs --scene ${opts.scene}`
  });

  let refDir = opts.refDir ? path.resolve(opts.refDir) : "";
  try {
    // 1. Optional Cycles 5.3 Full-AOV static reference (strict SHA-256 identity check before cache reuse!)
    if (opts.renderCycles && cfg.glb && cfg.sceneInfo) {
      refDir = refDir || path.join(outDir, "cycles_aov");
      fs.mkdirSync(refDir, { recursive: true });
      const glbAbs = path.resolve(REPO_ROOT, cfg.glb);
      const siAbs = path.resolve(REPO_ROOT, cfg.sceneInfo);
      const wantHash = expectedCyclesIdentityHash(opts, viewport, glbAbs, siAbs);
      const metaPath = path.join(refDir, "cycles_aov_meta.json");
      let cacheValid = false;
      if (fs.existsSync(metaPath)) {
        try {
          const cached = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          cacheValid =
            cached.referenceIdentityHash === wantHash &&
            cached.closureVerification?.passed === true &&
            cached.width === viewport[0] &&
            cached.height === viewport[1];
          if (!cacheValid) {
            console.log(`[calibrate] Cycles cache identity mismatch (want ${wantHash.slice(0, 12)}, got ${String(cached.referenceIdentityHash ?? "missing").slice(0, 12)}); re-rendering reference.`);
          }
        } catch {
          cacheValid = false;
        }
      }
      if (!cacheValid) {
        const cycArgs = [
          "-b",
          "--factory-startup",
          "--python-exit-code", "1",
          "--python",
          path.join(HERE, "oracles", "t1-cycles", "render_aov_bundle.py"),
          "--",
          "--scene-id", opts.scene,
          "--glb", glbAbs,
          "--scene-info", siAbs,
          "--out-dir", refDir,
          "--samples", String(opts.cyclesSamples),
          "--direct-samples", String(opts.cyclesDirectSamples),
          "--width", String(viewport[0]),
          "--height", String(viewport[1])
        ];
        if (opts.splitDirect) cycArgs.push("--split-direct");
        runSubprocess(BLENDER_EXE, cycArgs, "Cycles AOV bundle");
        hostLog.push(checkHostSafety("after-cycles-static"));
      }
    }

    // 2. Capture EEngine live AOVs non-invasively (strictly preserving temporal history!)
    const session = await openSession({ viewport });
    const consoleErrors = [];
    session.page.on("pageerror", (e) => consoleErrors.push(String(e)));
    session.page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });

    let dynTimeline = null;
    try {
      await session.page.goto(`${session.origin}${url}`, { waitUntil: "domcontentloaded", timeout: 90000 });
      await waitSceneReady(session, opts.warmup);
      hostLog.push(checkHostSafety("engine-ready"));

      // Non-invasive side-tap arming (NO debug view switch, NO temporal history reset!)
      // Wait for the lazy capture-only lighting-terms PSO to finish compiling while live, then pause cleanly.
      await session.ecp("visual", "set_lighting_terms", { on: true });
      await session.ecp("visual", "set_capture_taps", {
        taps: ["physical.composite", "taa.input", "taa.output", "present.input"]
      });
      await waitPipelinesQuiet(session, consoleErrors, 2, 45000, true);
      await session.ecp("session", "pause");
      await session.ecp("session", "step", { count: 1, dt: 1 / 60 });

      const aovNames = [
        "physical_composite",
        "pre_taa_hdr",
        "post_taa_hdr",
        "post_translucency_hdr",
        "albedo",
        "normal",
        "geo_normal",
        "roughness_metallic",
        "depth_linear",
        "velocity",
        "sun_shadow",
        "term_emit",
        "term_sun_diff",
        "term_sun_spec",
        "term_local_diff",
        "term_local_spec",
        "term_diff_ind",
        "term_spec_ind",
        "term_total",
        "term_media",
        "term_transmission"
      ];
      const rawAov = await session.ecp("visual", "capture_aov_float", {
        channels: aovNames,
        includeBinary: true,
        float32: true
      });
      const channelsMeta = {};
      for (const ch of aovNames) {
        const entry = rawAov.channels?.[ch];
        if (!entry || !entry.available || !entry.dataBase64) {
          channelsMeta[ch] = {
            available: false,
            provenance: entry?.provenance ?? "unavailable",
            reason: entry?.reason ?? "unavailable"
          };
          continue;
        }
        const buf = Buffer.from(entry.dataBase64, "base64");
        const fn = `engine.${ch}.f32`;
        fs.writeFileSync(path.join(engDir, fn), buf);
        channelsMeta[ch] = {
          available: true,
          file: fn,
          shape: [entry.height, entry.width, entry.components],
          dtype: entry.dtype,
          provenance: entry.provenance ?? "actual_captured",
          quantityKind: entry.quantityKind ?? "radiance_linear_rec709",
          frameIndex: entry.frameIndex ?? rawAov.viewFrame,
          resourceLabel: entry.resourceLabel ?? "",
          coordinateSpace: entry.coordinateSpace ?? "EEngine right-handed Y-up",
          colorSpace: entry.colorSpace ?? "",
          stats: entry.stats ?? null
        };
      }
      const engMeta = {
        protocol: "eengine-aov-dump-v1",
        sceneId: opts.scene,
        width: rawAov.internalResolution[0],
        height: rawAov.internalResolution[1],
        frameIndex: rawAov.viewFrame,
        frameCount: rawAov.frameCount,
        preExposure: rawAov.preExposure,
        displayExposure: rawAov.displayExposure,
        captureOverhead: rawAov.captureOverhead ?? null,
        camera: rawAov.camera,
        channels: channelsMeta
      };
      fs.writeFileSync(path.join(engDir, "engine_aov_meta.json"), JSON.stringify(engMeta, null, 2));
      await session.page.locator("canvas").first().screenshot({ path: path.join(outDir, "engine_display.png"), timeout: 30000 });

      // 3. Run Python Per-AOV Multi-Metric + Stage Closure + Multi-Mode ROI + tev EXR
      const calArgs = [
        path.join(HERE, "calibrate-aov.py"),
        "--mode", "static",
        "--engine-dir", engDir,
        "--out-dir", outDir
      ];
      if (refDir) calArgs.push("--ref-dir", refDir);
      if (opts.noExr) calArgs.push("--no-exr");
      runSubprocess(PYTHON_EXE, calArgs, "calibrate-aov.py (static)");

      // 4. Automatically inspect every discovered ROI peak pixel via `inspect_pixel_pipeline` + Rerun spatial snapshot
      const calReport = JSON.parse(fs.readFileSync(path.join(outDir, "calibration_report.json"), "utf8"));
      const probeCoords = [];
      for (const roi of calReport.discoveredRois ?? []) {
        if (Array.isArray(roi.peakPixel)) probeCoords.push({ mode: roi.mode, pixel: roi.peakPixel });
      }
      if (probeCoords.length === 0) {
        probeCoords.push({ mode: "center", pixel: [Math.floor(viewport[0] / 2), Math.floor(viewport[1] / 2)] });
      }
      const pixelReports = [];
      for (const item of probeCoords.slice(0, 5)) {
        const pxRep = await session.ecp("visual", "inspect_pixel_pipeline", { x: item.pixel[0], y: item.pixel[1] });
        pixelReports.push({ roiMode: item.mode, report: pxRep });
      }
      fs.writeFileSync(path.join(outDir, "roi_pixel_pipelines.json"), JSON.stringify(pixelReports, null, 2));

      if (opts.spatial) {
        const focusPx = probeCoords[0].pixel;
        const snap = await session.ecp("visual", "spatial_snapshot", {
          x: focusPx[0],
          y: focusPx[1],
          radius: 28,
          maxProbes: 2048,
          maxCells: 4096
        });
        const snapPath = path.join(outDir, "spatial_snapshot.json");
        fs.writeFileSync(snapPath, JSON.stringify(snap, null, 2));
        const imgPairs = [`display=${path.join(outDir, "engine_display.png")}`];
        for (const roi of (calReport.discoveredRois ?? []).slice(0, 3)) {
          imgPairs.push(`roi_${roi.mode}=${path.join(outDir, roi.cropImage)}`);
        }
        runSubprocess(
          PYTHON_EXE,
          [
            path.join(HERE, "rerun-bridge.py"),
            "--snapshots", snapPath,
            "--out-rrd", path.join(outDir, "spatial_diagnostics.rrd"),
            "--images", imgPairs.join(",")
          ],
          "rerun-bridge.py"
        );
      }

      // 5. Optional synchronized dynamic trajectory (strictly non-invasive, NO debug views toggled yet!)
      if (opts.dynamicFrames >= 2) {
        const dynEngDir = path.join(outDir, "dynamic_engine");
        fs.mkdirSync(dynEngDir, { recursive: true });
        const baseCam = await session.page.evaluate(() => {
          const c = globalThis.__EENGINE_ECP__.camera;
          const pos = [c.position.x, c.position.y, c.position.z];
          // Column-major viewMatrix row 2 is camera +Z axis (indices 2, 6, 10); camera looks along -Z!
          const vm = c.viewMatrix;
          const fwd = vm ? [-vm[2], -vm[6], -vm[10]] : [0, 0, -1];
          const tgt =
            c.target && Number.isFinite(c.target.x)
              ? [c.target.x, c.target.y, c.target.z]
              : [pos[0] + fwd[0] * 5, pos[1] + fwd[1] * 5, pos[2] + fwd[2] * 5];
          const fovDegrees = Number.isFinite(c.fovDegrees)
            ? c.fovDegrees
            : Number.isFinite(c.fov)
              ? c.fov
              : 50;
          return { pos, tgt, fovDegrees, near: c.near, far: c.far };
        });
        const framesMeta = [];
        const timelineFrames = [];
        const nDyn = opts.dynamicFrames;
        for (let fi = 0; fi < nDyn; fi++) {
          const t = fi / Math.max(1, nDyn - 1);
          const dx = Math.sin(t * Math.PI) * opts.dynamicRadius;
          const camPose = {
            position: [baseCam.pos[0] + dx, baseCam.pos[1], baseCam.pos[2]],
            target: [...baseCam.tgt],
            up: [0, 1, 0],
            fovDegrees: baseCam.fovDegrees,
            near: baseCam.near,
            far: baseCam.far
          };
          await session.page.evaluate((pose) => {
            if (typeof globalThis.blenderDemo?.setCamera === "function") {
              globalThis.blenderDemo.setCamera(pose.position, pose.target, false);
              return;
            }
            const c = globalThis.__EENGINE_ECP__.camera;
            c.position.set(pose.position[0], pose.position[1], pose.position[2]);
            c.lookAt({ x: pose.target[0], y: pose.target[1], z: pose.target[2] });
            c.update();
          }, camPose);
          await session.ecp("session", "step", { count: 1, dt: 1 / 30 });
          const cap = await captureChannels(session, ["physical_composite"], { float32: true });
          const entry = cap.physical_composite;
          const buf = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
          // Convert RGBA float32 -> RGB float32
          const rgb = new Float32Array(entry.width * entry.height * 3);
          for (let p = 0; p < entry.width * entry.height; p++) {
            rgb[p * 3] = entry.data[p * 4];
            rgb[p * 3 + 1] = entry.data[p * 4 + 1];
            rgb[p * 3 + 2] = entry.data[p * 4 + 2];
          }
          const fn = `frame_${String(fi).padStart(4, "0")}.f32`;
          fs.writeFileSync(path.join(dynEngDir, fn), Buffer.from(rgb.buffer));
          framesMeta.push({ frameIndex: fi, file: fn, width: entry.width, height: entry.height, camera: camPose });
          timelineFrames.push({ frameIndex: fi, timeSec: Number((fi / 30).toFixed(4)), camera: camPose });
        }
        dynTimeline = { protocol: "eengine-dynamic-timeline-v1", fps: 30, frames: timelineFrames };
        fs.writeFileSync(path.join(outDir, "dynamic_timeline.json"), JSON.stringify(dynTimeline, null, 2));
        fs.writeFileSync(
          path.join(dynEngDir, "engine_timeline_meta.json"),
          JSON.stringify({ protocol: "eengine-engine-timeline-v1", fps: 30, frames: framesMeta }, null, 2)
        );
      }

      // 6. Optional whole-engine RenderDebugView capture gallery (AFTER all non-invasive AOV & dynamic captures!)
      if (opts.debugViews) {
        const viewList = opts.debugViews.split(",").map((s) => s.trim()).filter(Boolean);
        const viewDir = path.join(outDir, "debug_views");
        fs.mkdirSync(viewDir, { recursive: true });
        await session.ecp("visual", "set_lighting_terms", { on: false });
        await session.ecp("visual", "clear_capture_taps", {});
        await session.ecp("session", "resume");
        await waitPipelinesQuiet(session, consoleErrors, 1);
        const viewResults = [];
        for (const v of viewList) {
          try {
            await session.ecp("visual", "set_debug_view", { view: v, preserveHistory: true });
            await waitPipelinesQuiet(session, consoleErrors, 2);
            const outPng = path.join(viewDir, `${v}.png`);
            await session.page.locator("canvas").first().screenshot({ path: outPng, timeout: 30000 });
            viewResults.push({ view: v, ok: true, image: `debug_views/${v}.png` });
          } catch (err) {
            viewResults.push({ view: v, ok: false, error: String(err?.message ?? err) });
          }
        }
        await session.ecp("visual", "set_debug_view", { view: "none", preserveHistory: true });
        fs.writeFileSync(path.join(outDir, "debug_views_manifest.json"), JSON.stringify(viewResults, null, 2));
      } else {
        await session.ecp("visual", "set_lighting_terms", { on: false });
        await session.ecp("visual", "clear_capture_taps", {});
      }
    } finally {
      await session.close().catch(() => {});
    }

    // 7. If synchronized dynamic capture ran AND Cycles is available, render matched timeline & run CVVDP
    if (dynTimeline && opts.renderCycles && cfg.glb && cfg.sceneInfo) {
      const dynRefDir = path.join(outDir, "dynamic_cycles");
      fs.mkdirSync(dynRefDir, { recursive: true });
      runSubprocess(
        BLENDER_EXE,
        [
          "-b",
          "--factory-startup",
          "--python-exit-code", "1",
          "--python",
          path.join(HERE, "oracles", "t1-cycles", "render_aov_bundle.py"),
          "--",
          "--scene-id", opts.scene,
          "--glb", path.resolve(REPO_ROOT, cfg.glb),
          "--scene-info", path.resolve(REPO_ROOT, cfg.sceneInfo),
          "--out-dir", dynRefDir,
          "--samples", String(Math.max(16, Math.floor(opts.cyclesSamples / 2))),
          "--width", String(viewport[0]),
          "--height", String(viewport[1]),
          "--timeline", path.join(outDir, "dynamic_timeline.json")
        ],
        "Cycles synchronized dynamic timeline"
      );
      runSubprocess(
        PYTHON_EXE,
        [
          path.join(HERE, "calibrate-aov.py"),
          "--mode", "dynamic",
          "--engine-dir", path.join(outDir, "dynamic_engine"),
          "--ref-dir", dynRefDir,
          "--out-dir", outDir
        ],
        "calibrate-aov.py (dynamic ColorVideoVDP)"
      );
    }

    hostLog.push(checkHostSafety("done"));
    fs.writeFileSync(
      path.join(outDir, "calibrate_session.json"),
      JSON.stringify({ scene: opts.scene, viewport, consoleErrors, hostLog }, null, 2)
    );
    console.log("CALIBRATE_DONE", outDir);
  } finally {
    await lock.release();
  }
}

main().catch((err) => {
  console.error("CALIBRATE_FAILED", err);
  process.exitCode = 1;
});
