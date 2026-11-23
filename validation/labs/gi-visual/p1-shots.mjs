// GI P1 screenshot lab: one Sponza load (closure settings), per pose (arcade, atrium,
// gallery) after the reference convergence (96 + 304 frames):
//   final.png    the presented frame, GI on, at a fixed exposure per pose (--exposures;
//                performanceCapture keeps exposure fixed, 5 by default, which leaves the
//                arcade and gallery nearly black). Use the same values for every code
//                version that is compared.
//   d.png        indirect diffuse D (tone-mapped; --d-scales fixes the scale per pose so
//                runs of two code versions are comparable)
//   rays.json    per 16 px probe tile, the share of rays answered on screen / by the
//                voxel world / by the sky (p1-shots-page.mjs rayMap, two traced frames)
// No GI-off frame: with GI off Native Surface uses the unoccluded diffuse IBL, which is
// not a "no indirect light" reference and reads brighter than GI on.
//
//   node validation/labs/gi-visual/p1-shots.mjs --label=p1 [--d-scales=arcade:S,...] [--exposures=arcade:E,...]
//
// Output .local/audit/gi-rework/<UTC>-p1-shots-<label>/.
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4193"));
const label = option("label", "run");
const perPose = (name) =>
  Object.fromEntries(
    option(name, "")
      .split(",")
      .filter(Boolean)
      .map((entry) => {
        const [pose, value] = entry.split(":");
        return [pose, Number(value)];
      })
  );
const fixedScales = perPose("d-scales");
const exposures = perPose("exposures");
// Display multiplier after tone mapping input (Renderer.setPresentationExposure, [0, 16]);
// fixed exposure itself is limited to 64, the arcade needs about 130.
const presentations = perPose("presentations");
// --exposure-sweep=4,16,64: no screenshots; per pose, D statistics after convergence at
// each fixed exposure. D is scene-referred, so it should not depend on the exposure.
const sweep = option("exposure-sweep", "")
  .split(",")
  .filter(Boolean)
  .map(Number);
const out = resolve(root, ".local/audit/gi-rework", new Date().toISOString().replaceAll(":", "-") + "-p1-shots-" + label);
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...data }));
const POSES = {
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const REF = { settle: 96, step: 304 };
const summary = { label, poses: {} };
let lab;
try {
  lab = await openLab({ folder: "sponza", port, chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"), headed: args.includes("--headed") });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") {
      pageErrors.push(message.text().slice(0, 2000));
      log("console-error", { text: message.text().slice(0, 600) });
    }
  });
  await page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1`, { waitUntil: "domcontentloaded", timeout: 180000 });
  const loadStarted = Date.now();
  for (;;) {
    const state = await page.evaluate(() => ({ report: window.sponzaDemo?.report?.() ?? null, devtools: !!window.rendererDevTools }));
    if (state.report?.failure) {
      throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
    }
    if (state.devtools && state.report?.ready) {
      break;
    }
    if (Date.now() - loadStarted > 300000) {
      throw new Error("example never became ready");
    }
    await page.waitForTimeout(1000);
  }
  const fs = (path) => `/@fs/${root.replaceAll("\\", "/")}/${path}`;
  const installed = await page.evaluate(async (u) => (await import(u)).install(), fs("validation/labs/gi-visual/page.mjs"));
  if (installed.gi?.enabled !== true) {
    throw new Error(`example GI is ${installed.gi?.enabled}, expected true`);
  }
  summary.adapter = await page.evaluate(() => window.rendererDevTools.inspectRenderer().device.adapterInfo?.description ?? "");
  log("adapter", { adapter: summary.adapter });
  await page.evaluate(() => window.giVisual.takeOver());
  await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport { visibility: visible !important; }" });
  await page.evaluate(async (u) => (await import(u)).installShots(), fs("validation/labs/gi-visual/p1-shots-page.mjs"));
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const shots = (name, ...params) => page.evaluate(({ name, params }) => window.giShots[name](...params), { name, params });
  const viewport = page.locator("#viewport");
  const shoot = async (file) => {
    await gv("present");
    await viewport.screenshot({ path: resolve(out, file) });
  };

  if (sweep.length > 0) {
    summary.sweep = {};
    for (const [name, pose] of Object.entries(POSES)) {
      summary.sweep[name] = [];
      for (const exposure of sweep) {
        await page.evaluate((value) => window.rendererDevTools.inspectRenderer().setFixedExposure(value), exposure);
        await gv("pose", pose.position, pose.target, true);
        await gv("settle", { frames: REF.settle });
        await gv("step", REF.step);
        const { png: _png, ...d } = await gv("d", { png: false });
        summary.sweep[name].push({ exposure, meanLuminance: d.meanLuminance, p50: d.p50, p99: d.p99, meanRgb: d.meanRgb });
        log("sweep", { name, exposure, meanLuminance: d.meanLuminance });
      }
      const values = summary.sweep[name].map((entry) => entry.meanLuminance);
      log("sweep-spread", { name, relative: +((Math.max(...values) - Math.min(...values)) / values[0]).toFixed(4) });
    }
    summary.pageErrors = pageErrors;
    await writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
    log("done", { out });
  }

  for (const [name, pose] of sweep.length > 0 ? [] : Object.entries(POSES)) {
    const exposure = exposures[name] ?? 5;
    const presentation = presentations[name] ?? 1;
    await page.evaluate(([value, display]) => {
      const renderer = window.rendererDevTools.inspectRenderer();
      renderer.setFixedExposure(value);
      renderer.setPresentationExposure(display);
    }, [exposure, presentation]);
    await gv("pose", pose.position, pose.target, true);
    const settled = await gv("settle", { frames: REF.settle });
    await gv("step", REF.step);
    await shoot(`${name}-final.png`);
    const d = await gv("d", { png: true, scale: fixedScales[name] ?? null });
    await writeFile(resolve(out, `${name}-d.png`), Buffer.from(d.png, "base64"));
    await shots("resetRayMap");
    const first = await shots("addRayMap");
    await gv("step", 1);
    const second = await shots("addRayMap");
    const rays = await shots("rayMap");
    await writeFile(resolve(out, `${name}-rays.json`), JSON.stringify(rays));
    const { png: _png, ...dStats } = d;
    summary.poses[name] = { exposure, settled, d: dStats, rays: { countShare: rays.countShare, energyShare: rays.energyShare, filled: second?.filled ?? first?.filled ?? null } };
    log("pose", { name, exposure, dScale: d.scale, meanLuminance: d.meanLuminance, countShare: rays.countShare, energyShare: rays.energyShare });
  }
  summary.pageErrors = pageErrors;
  await writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
  log("done", { out });
} finally {
  await lab?.close?.();
}
