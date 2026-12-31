/**
 * Fast, pure-production Flagship Visual Capture (`Atrium`, `Classroom`, `Barcelona`, `Lone Monk`).
 * Captures both settled display PNG and Frame-0 (cold cache) PNG using pure production shaders.
 *
 * Usage:
 *   node tools/truth-lab/capture_flagships.mjs --out .local/validation/truth-lab/cutover1-flagships [--scenes atrium,classroom,barcelona,lone-monk]
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = resolve(import.meta.dirname, "../..");
const imp = (p) => import(pathToFileURL(resolve(REPO, p)).href);
const { openSession } = await imp("tools/diagnostics/browser/session.mjs");
const { acquireGpuLock } = await imp("tools/ecp/gpu-lock.mjs");

function parseArgs(argv) {
  const out = { out: null, scenes: ["atrium", "classroom", "barcelona", "lone-monk"] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") out.out = argv[++i];
    else if (argv[i] === "--scenes") out.scenes = argv[++i].split(",");
  }
  if (!out.out) throw new Error("Required: --out <dir>");
  return out;
}

const CAMS = { classroom: "renderCam", barcelona: "Camera", "lone-monk": "cam.001" };

async function waitReady(page, timeoutMs = 180000) {
  const t0 = Date.now();
  for (;;) {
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
      return { ready, frame: r.frame_count, failed, gpuErrors: demo?.gpuErrors ?? [], demoFailure: demo?.failure ?? null, deviceLost: r.deviceLost };
    });
    if (st.failed || st.gpuErrors?.length || st.demoFailure || st.deviceLost) {
      throw new Error("Scene failure: " + JSON.stringify(st));
    }
    if (st.ready) return st;
    if (Date.now() - t0 > timeoutMs) throw new Error("Timeout waiting ready: " + JSON.stringify(st));
    await page.waitForTimeout(150);
  }
}

async function waitFrames(page, delta, timeoutMs = 90000) {
  const start = await page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
  const t0 = Date.now();
  for (;;) {
    const f = await page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
    if (f >= start + delta) return f;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFrames timeout at ${f}`);
    await page.waitForTimeout(60);
  }
}

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(REPO, args.out);
mkdirSync(outDir, { recursive: true });

const lock = await acquireGpuLock({
  repoRoot: REPO,
  owner: "truth-lab-capture-flagships",
  waitMs: 0,
  command: "capture_flagships"
});
try {
  for (const id of args.scenes) {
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
      await session.page.goto(`${session.origin}${route}?${q}`, { waitUntil: "domcontentloaded", timeout: 180000 });
      await waitReady(session.page);
      await waitFrames(session.page, 24);
      const canvas = session.page.locator("canvas").first();
      await canvas.screenshot({ path: join(outDir, `${id}.png`) });
      await session.ecp("visual", "reset_temporal_and_caches", {
        giCache: true,
        vsm: false,
        exposure: false
      });
      await waitFrames(session.page, 2);
      await canvas.screenshot({ path: join(outDir, `${id}_f0.png`) });
      console.log(`CAPTURED ${id} (${size[0]}x${size[1]}) errors=${session.consoleErrors.length}`);
    } finally {
      await session.close();
    }
  }
} finally {
  await lock.release();
}
