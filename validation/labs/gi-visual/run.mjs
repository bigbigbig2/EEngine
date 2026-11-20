// GI visual lab (effect test layers 2 and 3) on a real example page.
//
//   node validation/labs/gi-visual/run.mjs [--scene=sponza] [--quick] [--port=4198]
//
// Layer 2  fixed poses: final frame GI off / on, base colour, D (all light,
//          sun-only, sky-only, one shared exposure), screen ray sources, world
//          directory. Verdicts on support, Unknown, colour cast and sun share.
// Layer 3  stability: static D noise, camera dolly and pan stepped one frame at a
//          time, D frame-to-frame flicker, Unknown bricks, lost support, and the
//          final-image change of the same path with GI on minus GI off.
// Output   .local/validation/gi-visual/<UTC>-<scene>/ (PNGs, metrics.json,
//          report.html). Exit code 1 when any verdict fails.
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng, LINEAR } from "./png.mjs";
import { writeReport } from "./report.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const quick = args.includes("--quick");
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4198"));
const sceneName = option("scene", "sponza");

const SCENES = {
  sponza: {
    folder: "sponza",
    global: "sponzaDemo",
    poses: [
      { name: "atrium", position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
      { name: "arcade", position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
      { name: "upper", position: [-9, 5, 3.5], target: [5, 2, 0] },
      { name: "arcade-south", position: [8, 1.5, -3.8], target: [-8, 1.8, -3.8] },
      { name: "gallery", position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
    ],
    dolly: { from: [-9, 1.5, 3.5], to: [-3, 1.5, 3.5], look: [17, 0.3, 0] },
    pan: { position: [-9, 5, 3.5], target: [5, 2, 0], yaw: 0.45 }
  }
};
const spec = SCENES[sceneName];
if (!spec) throw new Error(`Unknown scene ${sceneName}; known: ${Object.keys(SCENES).join(", ")}`);
const poses = quick ? spec.poses.slice(0, 2) : spec.poses;
const MOTION_FRAMES = quick ? 60 : 150;

const THRESHOLDS = Object.freeze({
  supportedFraction: 0.99,
  unknownRays: 0.05,
  additivity: 0.15,
  sunShare: 0.5,
  redOverBlue: 0.85,
  staticCv: 0.05,
  staticNoisy: 0.02,
  motionFlickerP95: 0.02,
  motionUnknownBricks: 0.01,
  motionLostSupport: 0.01,
  finalExcessChange: 0.01
});

const runId = new Date().toISOString().replaceAll(":", "-") + "-" + sceneName;
const output = resolve(root, option("out", `.local/validation/gi-visual/${runId}`));
await mkdir(output, { recursive: true });
const metrics = { scene: sceneName, started: new Date().toISOString(), quick, thresholds: THRESHOLDS, poses: [], motion: {}, verdicts: [] };
const verdict = (group, name, value, limit, pass, note = "") => metrics.verdicts.push({ group, name, value, limit, pass, note });
// Reported for context only, never a failure: measures without a valid reference.
const info = (group, name, value, note = "") => metrics.verdicts.push({ group, name, value, limit: "info", pass: true, info: true, note });
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));

const lumLinear = (img, k) => 0.2126 * LINEAR[img.rgb[k * 3]] + 0.7152 * LINEAR[img.rgb[k * 3 + 1]] + 0.0722 * LINEAR[img.rgb[k * 3 + 2]];

/** Shadow-region lighting colour: sum(final) / sum(albedo) over pixels that are
 * dark with GI off but have a non-black albedo (the arcade shadows). */
function shadowLight(offImg, onImg, albedoImg) {
  const n = offImg.width * offImg.height;
  const lums = new Float64Array(n);
  for (let k = 0; k < n; k++) lums[k] = lumLinear(offImg, k);
  const sorted = Float64Array.from(lums).sort();
  const cut = sorted[Math.floor(n * 0.35)];
  const sum = { off: [0, 0, 0], on: [0, 0, 0], albedo: [0, 0, 0] };
  let pixels = 0;
  for (let k = 0; k < n; k++) {
    if (lums[k] > cut || lumLinear(albedoImg, k) < 0.03) continue;
    pixels++;
    for (let c = 0; c < 3; c++) {
      sum.off[c] += LINEAR[offImg.rgb[k * 3 + c]];
      sum.on[c] += LINEAR[onImg.rgb[k * 3 + c]];
      sum.albedo[c] += LINEAR[albedoImg.rgb[k * 3 + c]];
    }
  }
  const light = (s) => s.map((v, c) => v / Math.max(1e-9, sum.albedo[c]));
  const on = light(sum.on), off = light(sum.off);
  const l = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return { pixels: pixels / n, lightOn: on, lightOff: off, redOverBlueOn: on[0] / on[2], redOverBlueOff: off[0] / off[2], giGain: l(on) / Math.max(1e-9, l(off)) };
}

function changedFraction(a, b) {
  let changed = 0;
  const n = a.width * a.height;
  for (let k = 0; k < n; k++) {
    let d = 0;
    for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(a.rgb[k * 3 + c] - b.rgb[k * 3 + c]));
    if (d > 10) changed++;
  }
  return changed / n;
}

const percentile = (values, p) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
};

let server, chrome;
try {
  server = await createServer({
    configFile: resolve(root, `examples/integrated/${spec.folder}/vite.config.ts`),
    // Test-only: `?gi=0` starts the example with GI disabled (GI-off reference
    // without toggling GI at runtime, which is measured separately).
    plugins: [{ name: "gi-visual-startup-gi", enforce: "pre", transform(code, id) {
      if (!id.split("?")[0].endsWith(`/integrated/${spec.folder}/preset.ts`)) return;
      const from = 'globalIlluminationSettings({ enabled: true, profile: "performance" })';
      if (!code.includes(from)) throw new Error("GI preset changed; update gi-visual startup transform");
      return code.replace(from, 'globalIlluminationSettings({ enabled: new URLSearchParams(location.search).get("gi") !== "0", profile: "performance" })');
    } }],
    clearScreen: false,
    server: { hmr: false, host: "127.0.0.1", port, strictPort: true, fs: { allow: [root] } }
  });
  await server.listen();
  chrome = await launchChrome({ chromium, executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    headless: true, extraArgs: ["--force-device-scale-factor=1"] });
  const page = chrome.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  let rect = null;
  const load = async (gi) => {
    await page.goto(`http://127.0.0.1:${port}/integrated/${spec.folder}/?performanceCapture=1${gi ? "" : "&gi=0"}`, { waitUntil: "domcontentloaded" });
    const loadStarted = Date.now();
    for (;;) {
      const state = await page.evaluate((g) => ({ report: window[g]?.report?.() ?? null, devtools: !!window.rendererDevTools }), spec.global);
      if (state.report?.failure) throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
      if (state.devtools && state.report?.ready) break;
      if (Date.now() - loadStarted > 300000) throw new Error("example never became ready");
      await page.waitForTimeout(1000);
    }
    const moduleUrl = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/page.mjs`;
    const installed = await page.evaluate(async (url) => (await import(url)).install(), moduleUrl);
    await page.evaluate(() => window.giVisual.takeOver());
    await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport { visibility: visible !important; }" });
    rect = await page.evaluate(() => {
      const r = document.getElementById("viewport").getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    log("ready", { gi, ms: Date.now() - loadStarted, settings: installed.gi });
    if (installed.gi?.enabled !== gi) throw new Error(`example GI is ${installed.gi?.enabled}, expected ${gi}`);
  };
  await load(true);
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const shot = async (file) => {
    await gv("present");
    const buffer = await page.screenshot({ type: "png", clip: rect });
    if (file) await writeFile(resolve(output, file), buffer);
    return buffer;
  };
  const savePng = (file, base64) => writeFile(resolve(output, file), Buffer.from(base64, "base64"));
  /** Final-image temporal noise with the camera still: fraction of pixels whose
   * linear luminance std / mean over 32 frames exceeds 5 %. */
  // The GI settle only waits for the GI world; shadow pages (VSM) keep arriving
  // for a few hundred frames after a cut and step the image (measured 0.235 ->
  // 0.064 mean at frame 104 in the arcade). Wait for a stable frame mean.
  const waitStable = async (maxFrames = 600) => {
    const mean = async () => {
      const img = decodePng(await shot(null));
      let s = 0;
      for (let k = 0; k < img.width * img.height; k += 7) s += lumLinear(img, k);
      return s;
    };
    let previous = await mean();
    for (let used = 0; used < maxFrames; used += 24) {
      await gv("step", 24);
      const current = await mean();
      if (Math.abs(current - previous) <= 0.003 * Math.max(previous, 1e-6)) return used + 24;
      previous = current;
    }
    return maxFrames;
  };
  const staticFinal = async (pose, needGi) => {
    await gv("pose", pose.position, pose.target, true);
    await gv("settle", { frames: 96, needGi });
    const stableAfter = await waitStable();
    let sum = null, sq = null, width = 0, height = 0;
    const frames = 32;
    for (let i = 0; i < frames; i++) {
      await gv("step", 1);
      const image = decodePng(await shot(null));
      width = image.width;
      height = image.height;
      sum ??= new Float64Array(width * height);
      sq ??= new Float64Array(width * height);
      for (let k = 0; k < width * height; k++) {
        const l = lumLinear(image, k);
        sum[k] += l;
        sq[k] += l * l;
      }
    }
    let noisy = 0, counted = 0, cvSum = 0;
    for (let k = 0; k < width * height; k++) {
      const mean = sum[k] / frames;
      if (mean < 0.002) continue;
      const cv = Math.sqrt(Math.max(0, sq[k] / frames - mean * mean)) / mean;
      counted++;
      cvSum += cv;
      if (cv > 0.05) noisy++;
    }
    return { frames, stableAfter, pixels: counted / (width * height), noisyFraction: noisy / Math.max(1, counted), meanCv: cvSum / Math.max(1, counted) };
  };
  const lighting0 = await gv("lighting");
  metrics.lighting = lighting0;
  metrics.viewport = rect;

  // ---------------------------------------------------------------- layer 2: GI on
  for (const pose of poses) {
    await gv("pose", pose.position, pose.target, true);
    const settle = await gv("settle", { frames: 96 });
    await shot(`${pose.name}-gi-on.png`);
    const dAll = await gv("d", { png: true });
    await savePng(`${pose.name}-D-all.png`, dAll.png);
    const entry = { name: pose.name, position: pose.position, target: pose.target, settle,
      rays: await gv("rays"), world: await gv("world"), evidence: await gv("giEvidence") };
    entry.dAll = { ...dAll, png: undefined };
    // Changing the debug view recompiles the frame program; wait until frames render it.
    await gv("debugView", "base-color");
    await gv("step", 90);
    await shot(`${pose.name}-albedo.png`);
    await gv("debugView", "none");
    await gv("step", 90);
    await gv("setLighting", { sky: 0 });
    entry.settleSun = await gv("settle", { frames: 120 });
    const dSun = await gv("d", { png: true, scale: dAll.scale });
    await savePng(`${pose.name}-D-sun.png`, dSun.png);
    entry.dSun = { ...dSun, png: undefined };
    entry.raysSun = await gv("rays");
    await gv("setLighting", { sky: lighting0.skyLuminanceScale, solar: false });
    entry.settleSky = await gv("settle", { frames: 120 });
    const dSky = await gv("d", { png: true, scale: dAll.scale });
    await savePng(`${pose.name}-D-sky.png`, dSky.png);
    entry.dSky = { ...dSky, png: undefined };
    await gv("setLighting", { solar: lighting0.solarEnabled });
    await gv("settle", { frames: 64 });
    metrics.poses.push(entry);
    log("pose", { name: pose.name, dAll: entry.dAll.meanRgb, rb: entry.dAll.redOverBlue, sun: entry.dSun.meanLuminance, sky: entry.dSky.meanLuminance });
  }

  // ---------------------------------------------------------------- layer 3 helpers
  const pathPose = (kind, i, frames) => {
    const t = i / Math.max(1, frames - 1);
    if (kind === "dolly") {
      const position = spec.dolly.from.map((v, a) => v + (spec.dolly.to[a] - v) * t);
      return [position, position.map((v, a) => v + spec.dolly.look[a])];
    }
    const p = spec.pan.position, f = spec.pan.target.map((v, a) => v - p[a]);
    const angle = spec.pan.yaw * Math.sin(2 * Math.PI * t);
    const c = Math.cos(angle), s = Math.sin(angle);
    return [p, [p[0] + f[0] * c - f[2] * s, p[1] + f[1], p[2] + f[0] * s + f[2] * c]];
  };
  const runPath = async (kind, gi) => {
    const [p0, t0] = pathPose(kind, 0, MOTION_FRAMES);
    await gv("pose", p0, t0, true);
    await gv("settle", { frames: 64, needGi: gi });
    await gv("resetMotion");
    const frames = [];
    let previous = null;
    const changes = [];
    for (let i = 0; i < MOTION_FRAMES; i++) {
      const [p, t] = pathPose(kind, i, MOTION_FRAMES);
      await gv("pose", p, t, false);
      const frame = gi ? await gv("motionFrame", { detail: i % 5 === 0 }) : { frame: await gv("step", 1) };
      const buffer = await shot(i % 25 === 0 ? `${kind}-gi-${gi ? "on" : "off"}-${String(i).padStart(3, "0")}.png` : null);
      const image = decodePng(buffer);
      if (previous) changes.push(changedFraction(previous, image));
      previous = image;
      frames.push(frame);
    }
    return { frames, finalChange: changes };
  };

  // ---------------------------------------------------------------- layer 3: GI on
  await gv("pose", poses[0].position, poses[0].target, true);
  await gv("settle", { frames: 64 });
  metrics.motion.staticStableAfter = await waitStable();
  await gv("resetMotion");
  await gv("beginStatic");
  for (let i = 0; i < 64; i++) await gv("motionFrame");
  metrics.motion.static = await gv("endStatic");
  const motionOn = {};
  for (const kind of ["dolly", "pan"]) {
    motionOn[kind] = await runPath(kind, true);
    log("motion", { kind, gi: true });
  }

  metrics.motion.staticFinalOn = await staticFinal(poses[1] ?? poses[0], true);
  log("static-final", { gi: true, ...metrics.motion.staticFinalOn });

  // ---------------------------------------------------------------- runtime GI toggle
  // The example panel toggles GI on a live renderer; this must keep rendering.
  metrics.runtimeToggle = { ok: true, error: null };
  try {
    await gv("setGi", false);
    await gv("step", 30);
    await gv("setGi", true);
    const back = await gv("settle", { frames: 30, timeoutMs: 60000 });
    if (!back.known) throw new Error(`GI did not come back after re-enable: ${JSON.stringify(back.world?.lookup ?? null)}`);
  } catch (error) {
    metrics.runtimeToggle = { ok: false, error: String(error?.message ?? error).split("\n")[0] };
  }
  verdict("runtime", "toggle GI off/on on a live renderer keeps rendering", metrics.runtimeToggle.ok ? "ok" : metrics.runtimeToggle.error, "no error", metrics.runtimeToggle.ok);
  log("runtime-toggle", metrics.runtimeToggle);

  // ---------------------------------------------------------------- GI off pass (fresh page, GI off at startup)
  await load(false);
  for (const pose of poses) {
    await gv("pose", pose.position, pose.target, true);
    await gv("settle", { frames: 96, needGi: false });
    await shot(`${pose.name}-gi-off.png`);
  }
  metrics.motion.staticFinalOff = await staticFinal(poses[1] ?? poses[0], false);
  log("static-final", { gi: false, ...metrics.motion.staticFinalOff });
  // GI-off motion (4.6 min) only feeds an informational image-change baseline.
  const motionOff = {};
  if (args.includes("--motion-off")) {
    for (const kind of ["dolly", "pan"]) {
      motionOff[kind] = await runPath(kind, false);
      log("motion", { kind, gi: false });
    }
  }

  // ---------------------------------------------------------------- metrics + verdicts
  const { readFile } = await import("node:fs/promises");
  for (const entry of metrics.poses) {
    const load = async (suffix) => decodePng(await readFile(resolve(output, `${entry.name}-${suffix}.png`)));
    const albedo = await load("albedo");
    entry.shadow = shadowLight(await load("gi-off"), await load("gi-on"), albedo);
    // Geometry pixels = non-black in the base-colour view (sky renders exactly
    // black there); D texels map to them by the D/screen ratio. Unsupported D
    // texels are magenta in the D preview.
    if (entry.dAll.geometrySupportedFraction === null) {
      const dImage = await load("D-all");
      const sx = albedo.width / dImage.width, sy = albedo.height / dImage.height;
      let geometry = 0, supported = 0;
      for (let y = 0; y < dImage.height; y++) {
        for (let x = 0; x < dImage.width; x++) {
          const a = (Math.floor(y * sy) * albedo.width + Math.floor(x * sx)) * 3;
          if (albedo.rgb[a] === 0 && albedo.rgb[a + 1] === 0 && albedo.rgb[a + 2] === 0) continue;
          geometry++;
          const k = (y * dImage.width + x) * 3;
          if (!(dImage.rgb[k] === 255 && dImage.rgb[k + 1] === 0 && dImage.rgb[k + 2] === 255)) supported++;
        }
      }
      entry.dAll.geometrySupportedFraction = geometry ? supported / geometry : null;
      entry.dAll.geometrySource = "base-colour non-black pixels";
    }
    const p = entry.name;
    const unknownRays = entry.rays?.classes?.environmentUnknown?.fraction ?? 0;
    const lumAll = entry.dAll.meanLuminance, lumSun = entry.dSun.meanLuminance, lumSky = entry.dSky.meanLuminance;
    const additivity = Math.abs(lumAll - lumSun - lumSky) / Math.max(1e-9, lumAll);
    const supported = entry.dAll.geometrySupportedFraction ?? entry.dAll.supportedFraction;
    verdict(p, "D supported fraction (geometry pixels)", supported, `>= ${THRESHOLDS.supportedFraction}`, supported >= THRESHOLDS.supportedFraction,
      entry.dAll.geometrySource ?? "depth buffer");
    verdict(p, "GI world fully known after settle", entry.world?.lookup?.unknown ?? null, "= 0", entry.settle.known && entry.world?.lookup?.unknown === 0);
    verdict(p, "screen rays ending Unknown (sky fallback)", unknownRays, `<= ${THRESHOLDS.unknownRays}`, unknownRays <= THRESHOLDS.unknownRays);
    verdict(p, "D(all) = D(sun) + D(sky)", additivity, `<= ${THRESHOLDS.additivity}`, additivity <= THRESHOLDS.additivity);
    verdict(p, "sun share of D", lumSun / Math.max(1e-9, lumAll), `>= ${THRESHOLDS.sunShare}`, lumSun / Math.max(1e-9, lumAll) >= THRESHOLDS.sunShare,
      "heuristic: Sponza is a sunlit stone courtyard, indirect light should be mostly sun bounce");
    // W6: GI off uses the unoccluded sky IBL (sky visibility 1). Sponza's atrium
    // sees 10-23% of the sky (mesh-measured, execution record §18), so "GI on /
    // GI off" is not a reference: correct occlusion fails it. Sky correctness is
    // gated by sky-check.mjs against the rasterised mesh instead.
    info(p, "shadow brightness GI on / GI off (IBL ambient)", entry.shadow.giGain,
      "GI off = unoccluded sky; not a reference (sky-check.mjs gates sky visibility)");
    info(p, "shadow light colour R/B with GI on", entry.shadow.redOverBlueOn,
      `GI off ${entry.shadow.redOverBlueOff?.toFixed(3)}; final / albedo in shadow`);
    verdict(p, "D R/B (colour cast)", entry.dAll.redOverBlue, `>= ${THRESHOLDS.redOverBlue}`, entry.dAll.redOverBlue >= THRESHOLDS.redOverBlue,
      "heuristic: bounce from warm sandstone must not be blue-shifted");
  }
  const st = metrics.motion.static;
  verdict("static", "D temporal CV (64 frames)", st?.meanTemporalCv ?? null, `<= ${THRESHOLDS.staticCv}`, (st?.meanTemporalCv ?? 1) <= THRESHOLDS.staticCv);
  verdict("static", "D pixels with CV > 10%", st?.noisyFraction ?? null, `<= ${THRESHOLDS.staticNoisy}`, (st?.noisyFraction ?? 1) <= THRESHOLDS.staticNoisy);
  const sfOn = metrics.motion.staticFinalOn, sfOff = metrics.motion.staticFinalOff;
  const finalExcess = (sfOn?.noisyFraction ?? 1) - (sfOff?.noisyFraction ?? 0);
  verdict("static", "final image: noisy pixels (CV > 5 %, 32 still frames) GI on minus GI off", finalExcess, `<= ${THRESHOLDS.finalExcessChange}`,
    finalExcess <= THRESHOLDS.finalExcessChange, `GI on ${sfOn?.noisyFraction?.toFixed(4)} / GI off ${sfOff?.noisyFraction?.toFixed(4)}; the visible shimmer GI adds`);
  for (const kind of ["dolly", "pan"]) {
    const frames = motionOn[kind].frames;
    const flicker = frames.map((f) => f.flickerFraction).filter(Number.isFinite);
    const surface = Math.max(1, ...frames.map((f) => f.world?.lookup?.surface ?? 0));
    const unknown = Math.max(0, ...frames.map((f) => f.world?.lookup?.unknown ?? 0));
    const lost = frames.map((f) => f.lostSupport).filter(Number.isFinite);
    const meanOn = motionOn[kind].finalChange.reduce((a, b) => a + b, 0) / Math.max(1, motionOn[kind].finalChange.length);
    const offChanges = motionOff[kind]?.finalChange ?? [];
    const meanOff = offChanges.length ? offChanges.reduce((a, b) => a + b, 0) / offChanges.length : null;
    metrics.motion[kind] = {
      frames: frames.map((f) => ({ frame: f.frame, flicker: f.flickerFraction ?? null, change: f.meanRelativeChange ?? null, luminance: f.meanLuminance ?? null,
        redOverBlue: f.redOverBlue ?? null, lost: f.lostSupport ?? null, unknown: f.world?.lookup?.unknown ?? null, surface: f.world?.lookup?.surface ?? null,
        unknownRays: f.rays?.classes?.environmentUnknown?.fraction ?? null })),
      finalChangeOn: motionOn[kind].finalChange,
      finalChangeOff: offChanges,
      flickerP95: percentile(flicker, 0.95),
      flickerMean: flicker.reduce((a, b) => a + b, 0) / Math.max(1, flicker.length),
      maxUnknownBricks: unknown,
      unknownBrickFraction: unknown / surface,
      lostSupportMean: lost.reduce((a, b) => a + b, 0) / Math.max(1, lost.length),
      finalChangeMeanOn: meanOn,
      finalChangeMeanOff: meanOff,
      finalExcessChange: meanOff === null ? null : meanOn - meanOff
    };
    const m = metrics.motion[kind];
    verdict(kind, "D flicker (pixels changing > 20% per frame), p95", m.flickerP95, `<= ${THRESHOLDS.motionFlickerP95}`, (m.flickerP95 ?? 1) <= THRESHOLDS.motionFlickerP95);
    verdict(kind, "Unknown bricks during motion / surface bricks", m.unknownBrickFraction, `<= ${THRESHOLDS.motionUnknownBricks}`, m.unknownBrickFraction <= THRESHOLDS.motionUnknownBricks);
    verdict(kind, "D support lost per frame", m.lostSupportMean, `<= ${THRESHOLDS.motionLostSupport}`, m.lostSupportMean <= THRESHOLDS.motionLostSupport);

  }
  metrics.pageErrors = pageErrors;
  metrics.passed = metrics.verdicts.every((v) => v.pass);
  metrics.ended = new Date().toISOString();
  await writeFile(resolve(output, "metrics.json"), JSON.stringify(metrics, null, 2));
  await writeReport(output, metrics, poses);
  const failed = metrics.verdicts.filter((v) => !v.pass);
  log("finished", { output, passed: metrics.passed, failed: failed.length, verdicts: metrics.verdicts.length });
  for (const v of failed) console.log(`FAIL [${v.group}] ${v.name}: ${typeof v.value === "number" ? v.value.toFixed(4) : v.value} (limit ${v.limit})`);
  process.exitCode = metrics.passed ? 0 : 1;
} catch (error) {
  metrics.error = String(error?.stack ?? error);
  await writeFile(resolve(output, "metrics.json"), JSON.stringify(metrics, null, 2));
  log("error", { output, error: String(error?.message ?? error) });
  process.exitCode = 2;
} finally {
  await chrome?.close?.();
  await server?.close();
}
