import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { openSession, REPO_ROOT } from "./browser/session.mjs";
import { rendererInput, verifyInput } from "./lib/capture-identity.mjs";
import { shortFrame, checkSequence, compareShort, replayShort } from "./lib/short-frame.mjs";
import { heroEvents, heroBaseline, compareHero } from "./lib/hero-baseline.mjs";
import { installDispatchProbe } from "./lib/dispatch-probe.mjs";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const digest = data => createHash("sha256").update(data).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: REPO_ROOT, maxBuffer: 16777216 });

export function shortOptions(command, args) {
  const fields = ["scene", "pose", "event", "frames", "seed", "scale", "timeout", "mode", "scope", "size", "variable", "left", "right", "card", "reference", "reference-dir"];
  const { values } = parseArgs({ args, options: Object.fromEntries(fields.map(key => [key, { type: "string" }])) });
  if (command === "compare") {
    if (!values.left || !values.right || Object.keys(values).length !== 2) throw new Error("compare --left receipt --right receipt");
    return values;
  }
  const options = { scene: "hello-standard", pose: "atrium", event: "rings", frames: 4, seed: 0, scale: 0.67,
    timeout: 120000, mode: "ordinary", scope: 241, size: "1920x1080", card: "R0.07", ...values };
  for (const field of ["frames", "seed", "scale", "timeout", "scope"]) options[field] = Number(options[field]);
  options.viewport = options.size.split("x").map(Number);
  const hero = Object.hasOwn(heroEvents, options.scene);
  if (hero) {
    options.pose = values.pose ?? "original";
    options.event = values.event ?? "original-stop";
    if (!values.size) options.viewport = [640, 360];
    if (options.pose !== "original" || options.event !== "original-stop" || options.mode !== "ordinary" || command !== "quick" ||
        options.seed !== 0 || options.viewport[0] * options.viewport[1] > 1920 * 1080) throw new Error("invalid flagship probe");
    options.size = options.viewport.join("x");
  }
  if (!hero && options["reference-dir"]) throw new Error("reference-dir requires a flagship probe");
  const maxTimeout = hero ? 300000 : 120000;
  if ((!hero && (options.scene !== "hello-standard" || !["atrium", "sculpture"].includes(options.pose))) ||
      (!hero && !["rings", "static", "stop", "pan-stop", "work-cycle", "coat"].includes(options.event)) || !["ordinary", "split", "counts", "sandwich"].includes(options.mode) ||
      ![241, 378, 379, 390, 393, 396].includes(options.scope) || options.viewport.length !== 2 ||
      !options.viewport.every(side => Number.isInteger(side) && side >= 320 && side <= 4096) ||
      !Number.isInteger(options.frames) || options.frames < 1 || options.frames > 48 ||
      !Number.isInteger(options.timeout) || options.timeout <= 0 || options.timeout > maxTimeout ||
      !Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 65535 ||
      !(options.scale > 0 && options.scale <= 1) || values.left || values.right) throw new Error("invalid short probe input");
  if (options.event === "coat" && (command !== "quick" || options.mode !== "ordinary" || options.pose !== "atrium" ||
      options.viewport[0] * options.viewport[1] > 960 * 540)) throw new Error("coat requires ordinary atrium up to 960x540");
  if (options.event === "work-cycle") {
    if (options.mode !== "counts" || options.frames !== 3 || command !== "quick") throw new Error("work-cycle requires quick --mode counts --frames 3");
    options.scope = [241, 390, 393, 396];
  }
  if (options.event === "pan-stop" && (options.scale !== 1 || options.pose !== "atrium" || command !== "quick" || options.mode !== "ordinary" || options.seed !== 0)) throw new Error("pan-stop requires ordinary native atrium, seed 0");
  if (command === "abba") {
    if (!["ao", "gi", "ssr"].includes(values.variable) || options.mode !== "ordinary") throw new Error("abba requires one ordinary --variable ao|gi|ssr");
  } else if (values.variable) throw new Error("variable only valid for abba");
  return options;
}

async function recordPage({ frames, mode, pose, seed, event, timeout, variable, value }) {
  const bridge = globalThis.__EENGINE_ECP__;
  const renderer = bridge.renderer;
  const host = globalThis.eengineSceneHost;
  const preset = pose === "original" ? globalThis.blenderDemo.report().meta.cameras.find(camera => camera.active) :
    (await import("/modules/hello-standard/scene.ts")).HELLO_STANDARD_VIEWS[pose];
  const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
  panelFrameControl(renderer).paused = true;
  await bridge.invoke("session", "pause");
  if (!renderer.device.features.has("timestamp-query")) throw new Error("timestamp-query unavailable; no GPU timing claim");
  if (variable === "gi") renderer.setGlobalIlluminationSettings({ enabled: Boolean(value) });
  if (variable === "ao") renderer.setAmbientOcclusionSettings({ enabled: Boolean(value) });
  if (variable === "ssr") renderer.setScreenSpaceReflectionsSettings({ enabled: Boolean(value) });
  const step = async (index, record) => {
    const phase = event === "pan-stop" || event === "work-cycle" ? -1 : event === "static" ? 0 : event === "stop" ? Math.min(index, Math.floor(frames / 2)) : index;
    const sample = { position: preset.position, target: preset.target, fov: preset.fovDegrees, animT: (seed + phase + 1) / 60 };
    if (pose === "original") {
      delete sample.animT;
      if (preset.shiftNdc) sample.shift = preset.shiftNdc;
    }
    const rendererIndex = renderer.frame_count;
    if (event === "work-cycle" && index >= 1) sample.sun = [8, 64];
    host.apply(sample, index === -1 || (event === "work-cycle" && index === 2));
    if (record) globalThis.shortProbe?.arm(renderer.device);
    const submitted = await bridge.invoke("session", "step", { count: 1, dt: 1 / 60 });
    if (submitted.advanced !== 1) throw new Error("step deferred");
    const work = record && globalThis.shortProbe ? await globalThis.shortProbe.drain() : { dispatches: [] };
    const witness = host.evidence();
    if (!witness || witness.id !== host.id || witness.camera.position.some((value, axis) => Math.abs(value - sample.position[axis]) > 1e-5)) {
      throw new Error("pose not consumed");
    }
    return { rendererIndex, view: witness.viewFrame, sample, ...work, camera: witness.camera };
  };
  await step(-1, false);
  await renderer.waitForPendingPipelines();
  if (variable) {
    await step(-1, false);
    await renderer.waitForPendingPipelines();
  }
  if (event === "work-cycle") {
    const responseWindow = 36;
    const staticHistory = 8;
    for (let index = 0; index < responseWindow + staticHistory; index++) await step(0, false);
  }
  const observations = [];
  const capture = bridge.invoke("perf", "capture", { frames, warmup: 0, includeDocument: true, timeoutMs: timeout,
    conditions: { scene: host.id, camera: pose, residency: "observed", thermal: "uncontrolled" } });
  const runtime = renderer.devtools;
  while (runtime.captureState !== "recording") {
    const stopped = await Promise.race([capture.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 5))]);
    if (stopped) throw new Error("capture stopped before recording");
  }
  for (let index = 0; index < frames; index++) observations.push(await step(index, true));
  const report = await capture;
  const { document, timestampResolution, state, reasons } = report;
  const { queued, active, failed } = renderer.pipelinePreparationEvidence();
  return { observations, frames: document.frames.map(({ key, context, timings, outcome, finalization, incompleteReasons }) =>
    ({ key, context, timings, outcome, finalization, incompleteReasons })), catalog: document.catalogs.scopes,
    device: renderer.adapter_info, features: [...renderer.device.features].sort(), timestampResolution, state, reasons,
    pending: { queued, active, failed }, bootstrap: renderer.sceneUsesBootstrapShading(bridge.scene), mode };
}

async function preparePage(session, options, report) {
  const { page } = session;
  const query = new URLSearchParams({ ecp: "1", view: options.pose, renderScale: String(options.scale) });
  if (options.event === "pan-stop" || options.event === "coat") query.set("fixedExposure", "1");
  if (options.mode === "counts") await page.addInitScript(installDispatchProbe, { target: options.scope, mode: "counts" });
  let route = "/modules/hello-standard/index.html";
  if (options.pose === "original") {
    const url = new URL(options.page, session.origin);
    route = url.pathname;
    query.set("scene", options.scene);
    query.set("view", heroEvents[options.scene].camera);
    query.set("fixedExposure", "1");
  }
  await page.goto(session.origin + route + "?" + query, { waitUntil: "domcontentloaded", timeout: options.timeout });
  const began = Date.now();
  report.wait = [];
  for (;;) {
    const status = await page.evaluate(() => {
      const bridge = globalThis.__EENGINE_ECP__;
      const renderer = bridge?.renderer;
      const phase = document.getElementById("phase")?.textContent;
      if (!renderer || !globalThis.eengineSceneHost) return { phase, frame: 0 };
      const { queued, active, failed, activeLabel } = renderer.pipelinePreparationEvidence();
      const bootstrap = renderer.sceneUsesBootstrapShading(bridge.scene);
      const gi = renderer.globalIlluminationEvidence(bridge.scene);
      const live = renderer.globalIlluminationOracleWorldState(bridge.scene);
      const owners = live && { sdf: live.worldSdf.ready, pages: gi.worldSdf?.tilesComposed, rows: gi.worldSdf?.directoryRows,
        compileError: gi.worldSdf?.compileError, materials: Boolean(live.materials), cache: live.surfaceCache?.ready,
        probes: live.screenProbes?.ready, inline: live.generation.query.shadowInlineReady,
        steps: gi.worldUpdates, screenCount: gi.screens };
      const requested = renderer.globalIlluminationSettings.enabled;
      const ready = renderer.frame_count >= 15 && !bootstrap && !queued && !active && (!requested || (gi?.worldReady === true && owners?.screenCount > 0 && owners.steps > 0));
      const demo = globalThis.blenderDemo?.report?.();
      const gpuErrors = demo?.gpuErrors ?? [];
      const demoFailure = demo?.failure ?? null;
      return { ready, phase, owners, frame: renderer.frame_count, bootstrap, queued, active, failed, activeLabel,
        requested, world: gi?.worldReady ?? null, backlog: gi?.buildBacklog, capacityFailure: gi?.capacityFailure, generation: gi?.leaseGeneration,
        ...(gpuErrors.length ? { gpuErrors } : {}), ...(demoFailure ? { demoFailure } : {}) };
    });
    report.lastWait = status;
    const elapsed = Date.now() - began;
    if (elapsed >= report.wait.length * 5000) report.wait.push({ elapsed, ...status });
    if (session.consoleErrors.length || status.failed || status.capacityFailure || status.gpuErrors?.length || status.demoFailure) throw new Error("page preparation failed: " + JSON.stringify(status));
    if (status.ready) break;
    if (status.owners?.compileError) throw new Error("GI compilation failure: " + status.owners.compileError);
    if (elapsed >= options.timeout) throw new Error("page preparation timeout");
    await page.waitForTimeout(250);
  }
}

async function recordLeg(session, options, mode, value, leg) {
  const { page } = session;
  if (options.event === "pan-stop") leg.timingAfterDisarm = "static-atrium";
  if (mode === "split") await page.evaluate(installDispatchProbe, { target: options.scope, mode });
  const result = await page.evaluate(recordPage, { ...options, mode, value });
  if (mode === "split") await page.evaluate(() => globalThis.shortProbe.uninstall());
  const { observations, frames, catalog, ...detail } = result;
  const input = verifyInput(await page.evaluate(rendererInput), options.scale);
  const { viewFrame, configHash, ...grid } = input;
  if (options.variable && grid.effects[options.variable] !== Boolean(value)) throw new Error("variable not consumed");
  Object.assign(leg, detail, { expected: options.frames, viewFrame, configHash, catalog: catalog.filter(scope => scope.domain === "gpu"),
    condition: { scene: options.scene, input: options.inputHash ?? null, pose: options.pose, event: options.event, seed: options.seed, reference: options.reference ?? null,
      device: result.device, features: result.features, browser: session.chromeVersion, grid, samples: observations.map(({ sample, camera }) => ({ sample, camera })) },
    frames: frames.map(frame => shortFrame(catalog, frame, observations.find(row => row.rendererIndex === frame.context.rendererFrameIndex), mode, options.scope)) });
  checkSequence(leg.frames, options.frames);
  if (options.event === "work-cycle") {
    const { dispatchWork } = await import("./lib/dispatch-work.mjs");
    leg.work = leg.frames.map(frame => dispatchWork(frame, input.internal));
    if (leg.work[0].gi.response || leg.work[0].gi.reset || !leg.work[0].gi.checkerboard || !leg.work[1].gi.response || !leg.work[2].gi.reset) throw new Error("work-cycle state not consumed");
  }
  const expectedScope = { gi: 241, ssr: 184, ao: 377 }[options.variable];
  if (expectedScope && leg.frames.some(frame => frame.rows.some(row => row.id === expectedScope) !== Boolean(value))) {
    throw new Error("scope consumption mismatch: " + expectedScope);
  }
  if (viewFrame !== observations.at(-1).view || result.state !== "finalized" || result.bootstrap || Object.values(result.pending).some(Boolean) ||
      session.consoleErrors.length) throw new Error("unstable capture: " + JSON.stringify([result.pending, result.reasons, session.consoleErrors.slice(-2)]));
}

export async function shortBench(command, args, inspectScene) {
  const options = shortOptions(command, args);
  if (command === "compare") {
    const reports = [options.left, options.right].map(json);
    const [left, right] = reports.map(replayShort);
    const event = reports.some(report => report.baseline) ? compareHero(reports[0].baseline, reports[1].baseline) : null;
    console.log(JSON.stringify({ ...compareShort(left, right), event }));
    return;
  }
  const scene = options.pose === "original" ? inspectScene(options.scene, {
    referenceRoot: options["reference-dir"] ? resolve(REPO_ROOT, options["reference-dir"]) : undefined
  }) : null;
  if (scene) {
    if (scene.files !== "READY") throw new Error("missing flagship release: " + scene.id);
    if (options["reference-dir"] && scene.reference !== "READY") throw new Error("selected flagship reference is not verified: " + scene.referenceReason);
    Object.assign(options, {
      page: scene.page,
      inputHash: scene.inputHash,
      reference: options.reference ?? (scene.reference === "READY" ? (scene.sourceKey ?? "READY") : null)
    });
  }
  const start = Date.now();
  const report = { options, command, status: "INVALID", legs: [] };
  report.probeHash = digest(["short-bench.mjs", "lib/short-frame.mjs", "lib/dispatch-probe.mjs", "lib/dispatch-work.mjs", "lib/coat-lab.mjs", "lib/hero-baseline.mjs", "lib/temporal-replay.mjs", "lib/temporal-lab.mjs"].map(path =>
    readFileSync(join(import.meta.dirname, path), "utf8")).join("\n"));
  const directory = join(REPO_ROOT, ".local/validation/short-bench");
  const file = join(directory, command + "-" + start + ".json");
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: options.card, waitMs: 0, command: "bench " + command });
  let session, timer;
  const cleanups = [];
  try {
    mkdirSync(directory, { recursive: true });
    report.head = git("rev-parse", "HEAD").toString().trim();
    report.diff = digest(git("diff", "--no-color", "HEAD", "--", "engine/src", "examples", "tools/diagnostics"));
    const modes = options.mode === "sandwich" ? ["ordinary", "split", "ordinary"] : [options.mode];
    const sequence = command === "abba" ? [1, 0, 0, 1] : modes.map(() => null);
    let cancelled = false;
    const run = async () => {
      session = await openSession({ viewport: options.viewport });
      if (cancelled) return session.close();
      if (options.event === "coat") {
        const { installCoatLab } = await import("./lib/coat-lab.mjs");
        await session.page.addInitScript(installCoatLab);
      }
      await preparePage(session, options, report);
      report.prepareMs = Date.now() - start;
      if (scene) report.baseline = await heroBaseline(session, scene, join(directory, scene.id + "-" + start), options.frames >= 32 ? 32 : 8, {
        onCleanup: fn => cleanups.push(fn)
      });
      if (options.event === "coat") {
        const path = "/@fs/" + REPO_ROOT.replaceAll("\\", "/") + "/engine/src/render/reflections/SssrAbi.ts";
        report.coat = await session.page.evaluate(async path => {
          const { REFL_TRACE_DIAGNOSTICS: trace, REFL_COMPOSITE_DIAGNOSTICS: composite } = await import(path);
          return globalThis.coatLab({ trace, composite, compositeMask: Object.values(composite).reduce((mask, bit) => mask | bit, 0) });
        }, path);
      }
      if (options.event === "pan-stop") {
        const { temporalLab } = await import("./lib/temporal-lab.mjs");
        report.eventLab = await temporalLab(session, join(directory, "pan-stop-" + start));
      }
      for (const [index, value] of sequence.entries()) {
        const mode = modes[index] ?? "ordinary";
        const leg = { mode, value };
        report.legs.push(leg);
        if (cancelled) return;
        const began = Date.now();
        await recordLeg(session, options, mode, value, leg);
        leg.wallMs = Date.now() - began;
      }
      if (command === "abba") report.pairs = [compareShort(report.legs[0], report.legs[1], options.variable),
        compareShort(report.legs[3], report.legs[2], options.variable)];
      if (options.mode === "sandwich") {
        if (JSON.stringify(report.legs[0].condition) !== JSON.stringify(report.legs[1].condition)) throw new Error("different split conditions");
        report.closure = compareShort(report.legs[0], report.legs[2]);
      }
    };
    await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(() => { cancelled = true; reject(new Error("short probe timeout")); }, options.timeout); })]);
    report.status = "MEASURED";
  } catch (error) {
    report.error = String(error.message);
    report.console = session?.consoleErrors.slice(-3);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    for (const cleanup of cleanups) { try { cleanup(); } catch {} }
    try { await session?.close(); } finally {
      lock.release();
      report.wallMs = Date.now() - start;
      writeFileSync(file, JSON.stringify(report));
      console.log(JSON.stringify({ file, status: report.status, wallMs: report.wallMs, error: report.error,
        legs: report.legs.map(leg => ({ mode: leg.mode, samples: leg.frames?.length, command: leg.frames?.map(frame => frame.commandMs) })) }));
    }
  }
}
