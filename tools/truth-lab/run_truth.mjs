/**
 * Independent Truth-Lab Engine Runner.
 *
 * Loads a neutral scene JSON into /modules/truth-lab/index.html, verifies BOTH:
 *   1. Production linear composite (WITHOUT lighting-terms shader variant)
 *   2. Lighting-terms linear decomposition + per-module channels (WITH set_lighting_terms)
 *   3. Optional module ablation checks (gi=false, sssr=false, ao=false, shadows=false)
 *
 * Usage:
 *   node tools/truth-lab/run_truth.mjs --scene tools/truth-lab/scenes/t0-sun-plane.json --out .local/validation/truth-lab/engine/t0-sun-plane [--settle 48] [--ablate]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beginEvidence, endEvidence, claimFreshDirectory, inputFile, runtimeEvidence } from "./evidence.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const imp = (p) => import(pathToFileURL(resolve(REPO, p)).href);
const { openSession, captureChannels } = await imp("tools/diagnostics/browser/session.mjs");
const { acquireGpuLock } = await imp("tools/ecp/gpu-lock.mjs");

function parseArgs(argv) {
  const out = { scene: null, out: null, settle: 48, ablate: false, temporal: true, f0: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--scene") out.scene = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--settle") out.settle = Number(argv[++i]);
    else if (a === "--ablate") out.ablate = true;
    else if (a === "--no-temporal") out.temporal = false;
    else if (a === "--f0") out.f0 = true;
  }
  if (!out.scene || !out.out) throw new Error("Required: --scene <path> --out <dir>");
  return out;
}

async function waitSettled(page, { settle = 8, requireTerms = false, timeoutMs = 120000 } = {}) {
  await page.evaluate(() => window.__TRUTH_SET_RUNNING__?.(true));
  const t0 = Date.now();
  let readyFrame = null;
  for (;;) {
    const st = await page.evaluate((needTerms) => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r || !window.__TRUTH_READY__) return { ready: false, frame: 0 };
      const { queued, active, failed } = r.pipelinePreparationEvidence();
      const bootstrap = r.sceneUsesBootstrapShading(b.scene);
      const gi = r.globalIlluminationEvidence(b.scene);
      const requestedGi = r.globalIlluminationSettings.enabled;
      const audit = r.inspectAuditProducts?.();
      const hasTerms = Boolean(audit?.surface?.deferredLightingAudit?.lightingTerms);
      const ready =
        r.frame_count >= 8 &&
        !bootstrap &&
        !queued &&
        !active &&
        (!requestedGi || (gi?.worldReady === true && (gi?.screens ?? 0) > 0 && (gi?.worldUpdates ?? 0) > 0)) &&
        (!needTerms || hasTerms);
      return { ready, frame: r.frame_count, failed, deviceLost: r.deviceLost, bootstrap, queued, active, hasTerms, gi };
    }, requireTerms);
    if (st.failed || st.deviceLost) throw new Error("Truth-lab waitSettled failed: " + JSON.stringify(st));
    if (st.ready) {
      if (readyFrame === null) readyFrame = st.frame;
      if (st.frame >= readyFrame + settle) return st;
    } else {
      readyFrame = null;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error("Truth-lab waitSettled timeout: " + JSON.stringify(st));
    await page.waitForTimeout(80);
  }
}

async function captureFrozen(session, names) {
  await session.page.evaluate(async () => {
    window.__TRUTH_SET_RUNNING__?.(false);
    await globalThis.__EENGINE_ECP__.renderer.device.queue.onSubmittedWorkDone();
  });
  try {
    return await captureChannels(session, names);
  } finally {
    await session.page.evaluate(() => window.__TRUTH_SET_RUNNING__?.(true));
  }
}

function saveChannel(outDir, filename, ch) {
  if (!ch || !ch.available) {
    return { available: false, reason: ch?.reason ?? "missing" };
  }
  const buf = Buffer.from(ch.data.buffer, ch.data.byteOffset, ch.data.byteLength);
  writeFileSync(join(outDir, filename), buf);
  return {
    available: true,
    file: filename,
    width: ch.width,
    height: ch.height,
    stride: ch.stride,
    colorSpace: ch.colorSpace ?? "linear-rec709"
  };
}

const args = parseArgs(process.argv.slice(2));
const sceneSpec = JSON.parse(readFileSync(resolve(REPO, args.scene), "utf8"));
const outDir = resolve(REPO, args.out);
claimFreshDirectory(outDir);
const evidence = beginEvidence(REPO, args);
const sourceScene = inputFile(resolve(REPO, args.scene));
let session;
let manifest = { scene: sceneSpec.name, status: "INCOMPLETE", sourceScene, evidence, channels: {}, ablations: {} };

const width = Math.max(320, Number(sceneSpec.camera?.width ?? 640));
const height = Math.max(240, Number(sceneSpec.camera?.height ?? 360));

const lock = await acquireGpuLock({
  repoRoot: REPO,
  owner: `truth-lab:${sceneSpec.name}`,
  waitMs: 0,
  command: `run_truth ${sceneSpec.name}`
});

try {
  session = await openSession({ viewport: [width, height] });
  await session.page.addInitScript((sc) => {
    window.__TRUTH_SCENE__ = sc;
  }, sceneSpec);

  const q = new URLSearchParams({
    ecp: "1",
    renderScale: "1",
    exposure: "fixed",
    fixedExposure: "1"
  });
  const url = `${session.origin}/modules/truth-lab/index.html?${q}`;
  await session.page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });

  // Wait for renderer + pipelines + GI world ready.
  const t0 = Date.now();
  let readyStatus;
  for (;;) {
    readyStatus = await session.page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r || !window.__TRUTH_READY__) return { ready: false, frame: 0 };
      const { queued, active, failed } = r.pipelinePreparationEvidence();
      const bootstrap = r.sceneUsesBootstrapShading(b.scene);
      const gi = r.globalIlluminationEvidence(b.scene);
      const requested = r.globalIlluminationSettings.enabled;
      const ready =
        r.frame_count >= 8 &&
        !bootstrap &&
        !queued &&
        !active &&
        (!requested || (gi?.worldReady === true && (gi?.screens ?? 0) > 0 && (gi?.worldUpdates ?? 0) > 0));
      return {
        ready,
        frame: r.frame_count,
        failed,
        deviceLost: r.deviceLost,
        bootstrap,
        queued,
        active,
        gi
      };
    });
    if (readyStatus.failed || readyStatus.deviceLost || session.consoleErrors.length > 0) {
      throw new Error(
        "Truth-lab page failed: " + JSON.stringify({ ...readyStatus, consoleErrors: session.consoleErrors })
      );
    }
    if (readyStatus.ready) break;
    if (Date.now() - t0 > 120000) {
      throw new Error(
        "Truth-lab ready timeout: " + JSON.stringify({ ...readyStatus, consoleErrors: session.consoleErrors })
      );
    }
    await session.page.waitForTimeout(150);
  }

  if (!args.temporal) {
    await session.ecp("perf", "set_effects", { temporal: false });
  }

  // Arm ONLY physical.composite tap first (pure production shaders, NO lighting_terms variant).
  await session.ecp("visual", "set_capture_taps", { taps: ["physical.composite"] });

  manifest = {
    ...manifest,
    scene: sceneSpec.name,
    width,
    height,
    temporal: args.temporal,
    settleFrames: args.settle,
    readyFrame: readyStatus.frame,
    giEvidence: readyStatus.gi,
    runtime: await runtimeEvidence(session),
    resetCapture: args.f0 ? "WARM_IN_PAGE_GI_AND_TEMPORAL_RESET_AT_LEAST_TWO_READY_FRAMES; VSM_AND_EXPOSURE_RETAINED" : "NOT_REQUESTED",
    consoleErrors: [],
    channels: {},
    ablations: {}
  };

  if (args.f0) {
    // Warm in-page reset; waitSettled may advance beyond two frames. Not a cold launch.
    await session.ecp("visual", "reset_temporal_and_caches", { giCache: true, vsm: false, exposure: false });
    await waitSettled(session.page, { settle: 2 });
    const f0Cap = await captureFrozen(session, ["physical_composite", "gi_irradiance"]);
    manifest.channels.f0_composite = saveChannel(outDir, "f0_composite.f32", f0Cap.physical_composite);
    manifest.channels.f0_gi_irradiance = saveChannel(outDir, "f0_gi_irradiance.f32", f0Cap.gi_irradiance);
  }

  // Settle steady-state frames with PURE production shaders.
  await waitSettled(session.page, { settle: args.settle });
  await session.page.evaluate(async () => {
    window.__TRUTH_SET_RUNNING__?.(false);
    await globalThis.__EENGINE_ECP__.renderer.device.queue.onSubmittedWorkDone();
  });
  await session.page.locator("#viewport").screenshot({ path: join(outDir, "viewport.png"), timeout: 15000 });
  const prodCap = await captureFrozen(session, [
    "physical_composite",
    "linear_hdr",
    "albedo",
    "normal",
    "geo_normal",
    "roughness_metallic",
    "sun_shadow",
    "gi_irradiance",
    "gi_sky_vis",
    "indirect_diffuse",
    "indirect_specular",
    "sssr_raw",
    "sssr_trace",
    "local_direct"
  ]);
  for (const [k, v] of Object.entries(prodCap)) {
    const key = k === "physical_composite" ? "prod_composite" : k;
    manifest.channels[key] = saveChannel(outDir, `${key}.f32`, v);
  }

  // Now arm lighting_terms capture and wait until the lightingTerms PSOs finish compiling + settle 6 frames.
  await session.ecp("visual", "set_lighting_terms", { on: true });
  await waitSettled(session.page, { settle: 6, requireTerms: true });
  const termNames = [
    "physical_composite",
    "term_total",
    "term_emit",
    "term_sun",
    "term_sun_diff",
    "term_sun_spec",
    "term_local",
    "term_local_diff",
    "term_local_spec",
    "term_diff_ind",
    "term_env_diff",
    "term_gi_diff",
    "term_spec_ind",
    "term_env_spec",
    "term_gi_spec",
    "term_media",
    "term_transmission"
  ];
  const termCap = await captureFrozen(session, termNames);
  for (const [k, v] of Object.entries(termCap)) {
    const key = k === "physical_composite" ? "terms_composite" : k;
    manifest.channels[key] = saveChannel(outDir, `${key}.f32`, v);
  }
  await session.ecp("visual", "set_lighting_terms", { on: false });

  // Optional independent ablation cross-check: disable each module one at a time and read pure prod_composite!
  if (args.ablate) {
    const configs = [
      { id: "no_gi", patch: { gi: false } },
      { id: "no_ao", patch: { ao: false } },
      { id: "no_sssr", patch: { sssr: false } },
      { id: "no_gi_no_ao", patch: { gi: false, ao: false } }
    ];
    for (const cfg of configs) {
      await session.ecp("perf", "set_effects", { gi: true, ao: true, sssr: true, shadows: true, ...cfg.patch });
      await waitSettled(session.page, { settle: 12 });
      const cap = await captureFrozen(session, ["physical_composite"]);
      manifest.ablations[cfg.id] = saveChannel(outDir, `ablate_${cfg.id}.f32`, cap.physical_composite);
    }
    await session.ecp("perf", "set_effects", { gi: true, ao: true, sssr: true, shadows: true });
  }

  manifest.consoleErrors = session.consoleErrors;
  manifest.capturedFrame = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.frame_count);
  manifest.wallMs = Date.now() - t0;
  manifest.evidence = endEvidence(REPO, evidence);
  manifest.status = manifest.evidence.sameSource && manifest.consoleErrors.length === 0 && manifest.channels.prod_composite?.available
    ? "OBSERVED" : "INCOMPLETE";
  writeFileSync(join(outDir, "engine_manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`TRUTH_ENGINE_DONE ${sceneSpec.name} frame=${manifest.capturedFrame} wall=${manifest.wallMs}ms errors=${session.consoleErrors.length}`);
  if (manifest.status !== "OBSERVED") throw new Error("Truth-lab observation incomplete");
} catch (error) {
  manifest.status = "INCOMPLETE";
  manifest.failure = String(error?.stack ?? error);
  manifest.evidence = endEvidence(REPO, evidence);
  writeFileSync(join(outDir, "engine_manifest.json"), JSON.stringify(manifest, null, 2));
  throw error;
} finally {
  try { await session?.close(); } finally { lock.release(); }
}
