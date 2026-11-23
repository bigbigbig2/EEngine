// W6 R0: root-cause checks for the GI "grey-blue shadow" and darkness on Sponza.
//
//   node validation/labs/gi-visual/r0.mjs [--port=4199] [--poses=atrium,arcade,gallery]
//
// (a) Contribution split: final frame with GI on and off in the physical
//     lighting diagnostics all / diffuse-only / specular-only / direct-only.
//     Shadow pixels are those with ~zero direct light; their light colour per
//     contribution shows which term makes the shadow blue.
// (b) Voxel sun audit: in sun-only lighting, the GI world's incident irradiance
//     of sun-facing level-0 voxels against CPU sun visibility marched through
//     the store's own occupancy (independent of the VSM the GI samples).
// (c) Sky units: with the sun off, diffuse-only GI on versus GI off (diffuse IBL)
//     per pixel. Open surfaces should approach a ratio of 1; occlusion lowers it.
// Output .local/validation/gi-visual/<UTC>-r0/ (PNGs, r0.json, r0.html).
import { openLab } from "../host/lab-host.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng, LINEAR } from "./png.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4199"));
const POSES = {
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  upper: { position: [-9, 5, 3.5], target: [5, 2, 0] },
  "arcade-south": { position: [8, 1.5, -3.8], target: [-8, 1.8, -3.8] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const poseNames = option("poses", "atrium,arcade,gallery").split(",");
const MODES = ["all", "diffuse-only", "specular-only", "direct-only"];
const output = resolve(root, `.local/validation/gi-visual/${new Date().toISOString().replaceAll(":", "-")}-noise-split`);
await mkdir(output, { recursive: true });
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));
const result = { started: new Date().toISOString(), poses: {}, notes: [
  "Final frames are tone-mapped sRGB; linearised values are proportional to scene light only approximately, contributions are compared within one frame set.",
  "Shadow mask: base colour non-black and GI-on direct-only linear luminance below 2% of its 99th percentile."
] };

let lab;
try {
  lab = await openLab({ folder: "sponza", port, chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe") });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  let rect = null;
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const load = async (gi) => {
    await page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1${gi ? "" : "&gi=0"}`, { waitUntil: "domcontentloaded" });
    const started = Date.now();
    for (;;) {
      const state = await page.evaluate(() => ({ report: window.sponzaDemo?.report?.() ?? null, devtools: !!window.rendererDevTools }));
      if (state.report?.failure) throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
      if (state.devtools && state.report?.ready) break;
      if (Date.now() - started > 300000) throw new Error("example never became ready");
      await page.waitForTimeout(1000);
    }
    const url = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/page.mjs`;
    const installed = await page.evaluate(async (u) => (await import(u)).install(), url);
    if (installed.gi?.enabled !== gi) throw new Error(`GI is ${installed.gi?.enabled}, expected ${gi}`);
    await gv("takeOver");
    await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport { visibility: visible !important; }" });
    rect = await page.evaluate(() => {
      const r = document.getElementById("viewport").getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    log("ready", { gi });
  };
  const shot = async (file) => {
    await gv("present");
    const buffer = await page.screenshot({ type: "png", clip: rect });
    await writeFile(resolve(output, file), buffer);
    return decodePng(buffer);
  };

  await load(true);
  const url = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/sky-audit.mjs`;
  await page.evaluate(async (u) => { window.giSkyAudit = (await import(u)).installSkyAudit(); }, url);
  // W6 S3 diagnosis (~3 min): static D noise with the screen segment on/off and
  // the world lighting update live/frozen (test-only patches in this page).
  await gv("settle", { frames: 32 });
  await page.evaluate(() => {
    const r = window.rendererDevTools.inspectRenderer();
    const gi = [...r.worldStates.values()].find((s) => s?.gi)?.gi;
    const screen = [...gi.views.values()].map((v) => v.screen).find(Boolean);
    const proto = Object.getPrototypeOf(screen);
    const writeFrame = proto.writeFrame;
    proto.writeFrame = function (...args) {
      const o = window.__noiseScreen;
      if (o === undefined) return writeFrame.apply(this, args);
      const saved = this.policy;
      this.policy = { ...saved, screenDistance: o };
      try { return writeFrame.apply(this, args); } finally { this.policy = saved; }
    };
    const world = gi.world;
    const encodeLighting = world.encodeLighting;
    world.encodeLighting = function (command, capture, frame) {
      if (!window.__noiseFreeze) return encodeLighting.call(this, command, capture, frame);
      // Frozen: no world lighting passes; the screen reads the stored voxels.
      return this.lighting;
    };
  });
  const out = {};
  const atrium = { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] };
  for (const screen of [1.5, 0]) {
    for (const freeze of [false, true]) {
      await page.evaluate(({ screen, freeze }) => { window.__noiseScreen = screen; window.__noiseFreeze = freeze; }, { screen, freeze });
      await gv("pose", atrium.position, atrium.target, true);
      await page.evaluate(() => { window.__noiseFreeze = false; });
      await gv("settle", { frames: 160 });
      await page.evaluate((f) => { window.__noiseFreeze = f; }, freeze);
      await gv("step", 16);
      await gv("resetMotion");
      await gv("beginStatic");
      for (let i = 0; i < 64; i++) await gv("motionFrame");
      const s = await gv("endStatic");
      const key = `screen=${screen} world=${freeze ? "frozen" : "live"}`;
      out[key] = s;
      log("noise", { key, cv: s?.meanTemporalCv, weighted: s?.weightedTemporalCv, median: s?.medianTemporalCv, noisy: s?.noisyFraction });
    }
  }
  await page.evaluate(() => { window.__noiseScreen = undefined; window.__noiseFreeze = false; });
  await writeFile(resolve(output, "noise.json"), JSON.stringify(out, null, 2));
  log("finished", { output });
} catch (error) {
  log("error", { output, error: String(error?.stack ?? error) });
  process.exitCode = 2;
} finally {
  await lab?.close();
}
