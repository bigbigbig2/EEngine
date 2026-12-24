import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { captureChannels, openSession, pick, REPO_ROOT } from "./browser/session.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { flagshipLiveMeta, referenceFile, verifyFlagshipManifest } from "./lib/reference-cache.mjs";
import { sourceIdentity } from "./lib/evidence-set.mjs";
import { heroEvents } from "./lib/hero-baseline.mjs";
import { encodePng } from "./lib/png.mjs";
import { signalIdentity } from "./lib/signal-identity.mjs";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    scenes: { type: "string", default: "classroom,barcelona,lone-monk" },
    settle: { type: "string", default: "16" },
    timeout: { type: "string", default: "120000" },
    "reference-dir": { type: "string", default: ".local/validation/references" },
    "output-dir": { type: "string", default: ".local/validation/R0.20/parity" },
    "run-parity": { type: "boolean", default: true }
  }
});

const scenes = values.scenes.split(",").map(s => s.trim()).filter(Boolean);
const settle = Number(values.settle);
const timeout = Number(values.timeout);
const referenceRoot = resolve(REPO_ROOT, values["reference-dir"]);
const outputRoot = resolve(REPO_ROOT, values["output-dir"]);
if (!Number.isSafeInteger(settle) || settle < 0 || !Number.isFinite(timeout) || timeout <= 0) throw new Error("invalid capture sampling/deadline");
const manifestToolchain = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8"));
const pythonExe = manifestToolchain.pythonAudit?.exe;

async function waitReady(session, deadlineMs) {
  const start = Date.now();
  for (;;) {
    const status = await session.page.evaluate(() => {
      const bridge = globalThis.__EENGINE_ECP__;
      const renderer = bridge?.renderer;
      if (!renderer || !globalThis.eengineSceneHost) return { ready: false, frame: 0 };
      const { queued, active, failed } = renderer.pipelinePreparationEvidence();
      const bootstrap = renderer.sceneUsesBootstrapShading(bridge.scene);
      const gi = renderer.globalIlluminationEvidence(bridge.scene);
      const live = renderer.globalIlluminationOracleWorldState(bridge.scene);
      const requested = renderer.globalIlluminationSettings.enabled;
      const ready =
        renderer.frame_count >= 15 &&
        !bootstrap &&
        !queued &&
        !active &&
        (!requested || (gi?.worldReady === true && (gi?.screens ?? 0) > 0 && (gi?.worldUpdates ?? 0) > 0));
      const demo = globalThis.blenderDemo?.report?.();
      const gpuErrors = demo?.gpuErrors ?? [];
      const demoFailure = demo?.failure ?? null;
      return { ready, frame: renderer.frame_count, bootstrap, queued, active, failed, capacityFailure: gi?.capacityFailure, compileError: gi?.worldSdf?.compileError ?? null, worldReady: gi?.worldReady ?? null, hasLive: Boolean(live), ...(gpuErrors.length ? { gpuErrors } : {}), ...(demoFailure ? { demoFailure } : {}) };
    });
    if (session.consoleErrors.length || status.failed || status.capacityFailure || status.compileError || status.gpuErrors?.length || status.demoFailure) {
      throw new Error(`live C preparation failed: ${JSON.stringify({ status, console: session.consoleErrors.slice(-3) })}`);
    }
    if (status.ready) return status;
    if (Date.now() - start > deadlineMs) throw new Error(`live C preparation timeout: ${JSON.stringify(status)}`);
    await session.page.waitForTimeout(250);
  }
}

const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: "R0.20-live-c-parity",
  waitMs: 0,
  command: `capture-flagship-live-c --scenes ${scenes.join(",")}`
});

const captured = [];
try {
  for (const id of scenes) {
    const info = JSON.parse(readFileSync(resolve(REPO_ROOT, `.local/assets/blender-${id}/scene-info.json`), "utf8"));
    const [w, h] = info.resolution;
    const referenceDirectory = resolve(referenceRoot, id, "original");
    const reference = JSON.parse(readFileSync(join(referenceDirectory, "manifest.json"), "utf8"));
    verifyFlagshipManifest(referenceDirectory, reference);
    const implementation = sourceIdentity(REPO_ROOT);
    const camId = heroEvents[id].camera;
    const outDir = resolve(outputRoot, id);
    mkdirSync(outDir, { recursive: true });

    const session = await openSession({ viewport: [w, h] });
    try {
      const q = new URLSearchParams({
        scene: id,
        view: camId,
        ecp: "1",
        renderScale: "1",
        fixedExposure: "1"
      });
      await session.page.goto(`${session.origin}/blender-scenes/index.html?${q}`, {
        waitUntil: "domcontentloaded",
        timeout
      });
      await waitReady(session, timeout);

      // Pause panel loop and settle fixed original camera at exact native resolution [w, h]
      const metaCheck = await session.page.evaluate(async () => {
        const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
        panelFrameControl(globalThis.__EENGINE_ECP__.renderer).paused = true;
        const rep = globalThis.blenderDemo.report();
        if (rep.failure || rep.gpuErrors.length) throw new Error(rep.failure ?? rep.gpuErrors[0]);
        globalThis.__EENGINE_ECP__.renderer.bloom_enabled = false;
        globalThis.__EENGINE_ECP__.renderer.lens_flare_enabled = false;
        return { sceneId: rep.sceneId, sceneInput: rep.sceneInput, camera: rep.meta.cameras.find(c => c.active) };
      });
      if (metaCheck.sceneId !== id || metaCheck.sceneInput.photography.auto || metaCheck.sceneInput.photography.fixed !== 1) {
        throw new Error(`Unlocked photography or scene mismatch on ${id}`);
      }
      await session.ecp("session", "pause");
      const activeCam = metaCheck.camera;
      const aspect = w / h;
      const shiftNdc = activeCam.shiftNdc
        ? activeCam.shiftNdc
        : activeCam.shift
          ? (activeCam.sensorFit === "VERTICAL" || ((activeCam.sensorFit ?? "AUTO") === "AUTO" && aspect < 1)
              ? [(2 * activeCam.shift[0]) / aspect, 2 * activeCam.shift[1]]
              : [2 * activeCam.shift[0], 2 * activeCam.shift[1] * aspect])
          : [0, 0];
      const sample = { position: activeCam.position, target: activeCam.target, fov: activeCam.fovDegrees, shift: shiftNdc };
      const step = async (cut) =>
        session.page.evaluate(
          async ({ sample, cut }) => {
            const host = globalThis.eengineSceneHost;
            host.apply(sample, cut);
            const r = await globalThis.__EENGINE_ECP__.invoke("session", "step", { count: 1, dt: 1 / 60 });
            if (r.advanced !== 1) throw new Error("step deferred");
            return host.evidence();
          },
          { sample, cut }
        );

      await step(true);
      for (let i = 0; i < settle; i++) await step(false);

      let actual;
      let linRgb;
      let physSig;
      let displayState;
      try {
        await session.ecp("visual", "set_capture_taps", { taps: ["physical.composite"] });
        actual = await step(false);
        const channels = await captureChannels(session, ["physical_composite"], { float32: false });
        if (!channels.physical_composite?.available) {
          throw new Error(`physical_composite unavailable on ${id}: ${channels.physical_composite?.reason}`);
        }
        physSig = signalIdentity("physical_composite", channels.physical_composite);
        if (actual.viewFrame !== physSig.view) {
          throw new Error(`viewFrame mismatch on ${id}: ${actual.viewFrame} !== ${physSig.view}`);
        }
        if (channels.physical_composite.width !== w || channels.physical_composite.height !== h) {
          throw new Error(`grid mismatch on ${id}: ${channels.physical_composite.width}x${channels.physical_composite.height} !== ${w}x${h}`);
        }
        linRgb = pick(channels.physical_composite, [0, 1, 2]);
        displayState = await captureDisplayState(session);
        if (displayState.viewFrame !== physSig.view) throw new Error("display state belongs to another view");
        await session.page.locator("#viewport").screenshot({ path: join(outDir, "live_canvas.png"), timeout: 10000 });
      } finally {
        const off = await session.ecp("visual", "clear_capture_taps");
        if (off.armed || off.stagingBytes !== 0) throw new Error(`Retained capture taps on ${id}`);
      }

      const f32Path = join(outDir, "live_linear.f32");
      writeFileSync(f32Path, Buffer.from(linRgb.buffer, linRgb.byteOffset, linRgb.byteLength));
      const engineView = await engineDisplayTransform(REPO_ROOT, displayState);
      const rgba = engineView.apply(linRgb, w, h);
      const dispPath = join(outDir, "live_engine_display.png");
      writeFileSync(dispPath, encodePng(w, h, rgba));
      if (JSON.stringify(sourceIdentity(REPO_ROOT)) !== JSON.stringify(implementation)) throw new Error("source changed during live capture");
      const displayStatePath = join(outDir, "live_display_state.json");
      writeFileSync(displayStatePath, JSON.stringify(displayState, null, 2) + "\n");
      const capMeta = flagshipLiveMeta({ sceneId: id, reference, camera: activeCam, actual, signal: physSig,
        displayTransform: engineView.info, implementation, sampling: { settleFrames: settle, dt: 1 / 60 },
        outputs: { "live_linear.f32": referenceFile(f32Path), "live_engine_display.png": referenceFile(dispPath),
          "live_canvas.png": referenceFile(join(outDir, "live_canvas.png")), "live_display_state.json": referenceFile(displayStatePath) } });
      writeFileSync(join(outDir, "live_meta.json"), JSON.stringify(capMeta, null, 2) + "\n");
      captured.push({ id, outDir, f32Path, dispPath, w, h });
      console.log(`[live-c] Captured ${id} ${w}x${h} viewFrame=${actual.viewFrame}`);
    } finally {
      await session.close();
    }
  }

  // JOD evaluation may use CUDA. Keep the same device lock through the entire
  // capture/score transaction, including the Python child process.
  if (values["run-parity"] && pythonExe && existsSync(pythonExe)) {
    const results = [];
    for (const item of captured) {
      const refDir = resolve(referenceRoot, item.id, "original");
      const r = spawnSync(
        pythonExe,
        [
          resolve(REPO_ROOT, "tools/diagnostics/compare-flagship-abc.py"),
          "--scene",
          item.id,
          "--ref-dir",
          refDir,
          "--live-f32",
          item.f32Path,
          "--live-png",
          item.dispPath,
          "--out-dir",
          item.outDir
        ],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 180000 }
      );
      if (r.status !== 0) {
        throw new Error(`compare-flagship-abc.py failed for ${item.id}:\n${r.stderr}\n${r.stdout}`);
      }
      results.push(JSON.parse(r.stdout));
    }
    console.log("\n========== FLAGSHIP A <-> B <-> C PARITY ==========");
    console.log(JSON.stringify(results, null, 2));
  }
} finally {
  lock.release();
}
