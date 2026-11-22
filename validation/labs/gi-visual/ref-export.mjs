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
//
// W6 reference export (current use):
//   node validation/labs/gi-visual/ref-export.mjs --scene=sponza|dungeon [--with-split] [--fast]
// writes <cache>/engine.json (engine D at sample pixels after 96 + 304 frames).
// --with-split also writes engine-split.json (sun only / sky only) in the same page
// load, reusing the main pass as the "all" channel (REF_SPLIT=1 does the split alone).
// --fast settles 48 + 152 frames: exploratory only, not comparable with gate runs.
import { openLab } from "../host/lab-host.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodePng, LINEAR } from "./png.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
// --scene=sponza (default) | dungeon (raw source glb, ?mode=raw).
const SCENE = option("scene", "sponza");
const SCENE_SPEC = {
  sponza: { config: "examples/integrated/sponza/vite.config.ts", path: "/integrated/sponza/?performanceCapture=1&renderScale=1",
    model: "examples/integrated/sponza/assets/source/Sponza.gltf", cache: ".local/audit/sponza-ref" },
  dungeon: { config: "examples/integrated/dungeon-warkarma-texture-compression/vite.config.ts",
    path: "/integrated/dungeon-warkarma-texture-compression/?performanceCapture=1&mode=raw",
    model: "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb", cache: ".local/audit/dungeon-ref" }
}[SCENE];
if (!SCENE_SPEC) throw new Error(`unknown scene ${SCENE}`);
const port = Number(option("port", "4199"));
const withSplit = args.includes("--with-split");
const fast = args.includes("--fast");
const SETTLE = fast ? 48 : 96, STEP = fast ? 152 : 304;
const POSES = {
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  upper: { position: [-9, 5, 3.5], target: [5, 2, 0] },
  "arcade-south": { position: [8, 1.5, -3.8], target: [-8, 1.8, -3.8] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const poseNames = option("poses", "atrium,arcade,gallery").split(",");
const MODES = ["all", "diffuse-only", "specular-only", "direct-only"];
const output = resolve(root, `.local/validation/gi-visual/${new Date().toISOString().replaceAll(":", "-")}-sponza-ref`);
await mkdir(output, { recursive: true });
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));
const result = { started: new Date().toISOString(), poses: {}, notes: [
  "Final frames are tone-mapped sRGB; linearised values are proportional to scene light only approximately, contributions are compared within one frame set.",
  "Shadow mask: base colour non-black and GI-on direct-only linear luminance below 2% of its 99th percentile."
] };

let lab;
try {
  lab = await openLab({ folder: SCENE_SPEC.config.split("/")[2], port, chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe") });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  let rect = null;
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const load = async (gi) => {
    await page.goto(`${lab.origin}${SCENE_SPEC.path}${gi ? "" : "&gi=0"}`, { waitUntil: "domcontentloaded" });
    const started = Date.now();
    for (;;) {
      const state = await page.evaluate(() => ({
        report: window.sponzaDemo?.report?.() ?? { ready: window.rendererDevTools?.status?.()?.ready ?? false },
        devtools: !!window.rendererDevTools }));
      if (state.report?.failure) throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
      if (state.devtools && state.report?.ready) break;
      if (Date.now() - started > 300000) throw new Error("example never became ready");
      await page.waitForTimeout(1000);
    }
    const url = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/page.mjs`;
    const installed = await page.evaluate(async (u) => (await import(u)).install(), url);
    if (installed.gi?.enabled !== gi) {
      if (SCENE === "sponza") throw new Error(`GI is ${installed.gi?.enabled}, expected ${gi}`);
      await page.evaluate((on) => window.giVisual.setGi(on), gi);
    }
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
  // W6 experiment 1, browser half (~2.5 min): engine inputs + engine D at sample pixels.
  const cache = resolve(root, SCENE_SPEC.cache);
  await mkdir(cache, { recursive: true });
  const refUrl = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/ref-page.mjs`;
  await page.evaluate(async (u) => { window.giRef = (await import(u)).installReference(); }, refUrl);
  const t0 = Date.now();
  const { existsSync } = await import("node:fs");
  const materialsFile = resolve(cache, "materials.json");
  if (!existsSync(materialsFile)) {
    const gltfUrl = `/@fs/${root.replaceAll("\\", "/")}/${SCENE_SPEC.model}`;
    const materials = await page.evaluate((u) => window.giRef.materials(u), gltfUrl);
    await writeFile(materialsFile, JSON.stringify(materials));
    log("materials", { count: materials.length, ms: Date.now() - t0 });
  }
  if (SCENE !== "sponza") {
    const { readFile: rf } = await import("node:fs/promises");
    for (const [name, pose] of Object.entries(JSON.parse(await rf(resolve(cache, "poses.json"), "utf8")))) POSES[name] = pose;
  }
  const poses = SCENE === "sponza" ? ["arcade", "atrium", "gallery"] : Object.keys(POSES).filter((k) => k.startsWith("auto-"));
  if (process.env.REF_LEAK) {
    // Arcade region from the arcade samples (p5-p95 of z, y below the gallery floor).
    const { readFile } = await import("node:fs/promises");
    const previous = JSON.parse(await readFile(resolve(cache, "engine.json"), "utf8"));
    const pts = previous.poses.arcade.samples.filter((x) => x.valid).map((x) => x.p);
    const q = (a, f) => { const v = pts.map((x) => x[a]).sort((x, y) => x - y); return v[Math.floor(f * (v.length - 1))]; };
    const box = [[q(0, 0.02), 0.05, q(2, 0.05)], [q(0, 0.98), Number(process.env.REF_LEAK_YMAX ?? 6), q(2, 0.95)]];
    log("box", { box });
    const lighting0 = await gv("lighting");
    await gv("pose", POSES.arcade.position, POSES.arcade.target, true);
    await gv("setLighting", { solar: false });
    await gv("settle", { frames: SETTLE });
    await gv("step", STEP);
    const result = { box };
    result.probes = await page.evaluate((b) => window.giRef.probeLeak({ box: b }), box);
    result.gather = await page.evaluate((b) => window.giRef.gatherLeak({ box: b }), box);
    await gv("step", 1);
    result.gather2 = await page.evaluate((b) => window.giRef.gatherLeak({ box: b }), box);
    await gv("setLighting", { solar: lighting0.solarEnabled });
    await writeFile(resolve(cache, "leak.json"), JSON.stringify(result, null, 2));
    log("leak", result);
    log("finished", { output: cache, ms: Date.now() - t0 });
  } else if (process.env.REF_SPLIT) {
    // Same sample pixels as engine.json; engine D with sun only, sky only and
    // both again, each after 400 frames, for the per-channel comparison.
    const { readFile } = await import("node:fs/promises");
    const previous = JSON.parse(await readFile(resolve(cache, "engine.json"), "utf8"));
    const lighting0 = await gv("lighting");
    const restore = { sky: lighting0.skyLuminanceScale, solar: lighting0.solarEnabled };
    const split = { poses: {} };
    for (const name of poses) {
      const pose = POSES[name];
      const pixels = previous.poses[name].samples.map((s) => [s.px, s.py]);
      await gv("pose", pose.position, pose.target, true);
      const result = {};
      for (const [mode, setting] of [["sun", { sky: 0 }], ["sky", { solar: false }], ["all", {}]]) {
        await gv("setLighting", restore);
        await gv("setLighting", setting);
        await gv("settle", { frames: SETTLE });
        await gv("step", STEP);
        const r = await page.evaluate((list) => window.giRef.samples({ pixels: list }), pixels);
        result[mode] = r.samples.map((x) => (x.valid ? x.D : null));
        log("split", { pose: name, mode, ms: Date.now() - t0 });
      }
      await gv("setLighting", restore);
      split.poses[name] = result;
    }
    await writeFile(resolve(cache, "engine-split.json"), JSON.stringify(split));
    log("finished", { output: cache, ms: Date.now() - t0 });
  } else {
  const out = { poses: {}, ...(fast ? { fast: true } : {}) };
  const split = { poses: {} };
  const splitLighting = withSplit ? await gv("lighting") : null;
  const restore = splitLighting && { sky: splitLighting.skyLuminanceScale, solar: splitLighting.solarEnabled };
  await gv("pose", POSES[poses[0]].position, POSES[poses[0]].target, true);
  await gv("settle", { frames: SETTLE });
  out.lighting = await page.evaluate((p) => window.giRef.lighting(p), POSES[poses[0]].position);
  log("lighting", { sun: out.lighting.sunIrradiance, skyZenith: out.lighting.sky.slice(0, 3) });
  for (const name of poses) {
    const pose = POSES[name];
    await gv("pose", pose.position, pose.target, true);
    await gv("settle", { frames: SETTLE });
    const early = await page.evaluate(() => window.giRef.samples({ stride: 48 }));
    await gv("step", STEP);
    const pixels = early.samples.map((s) => [s.px, s.py]);
    const late = await page.evaluate((p) => window.giRef.samples({ pixels: p }), pixels);
    out.poses[name] = { camera: late.camera, width: late.width, height: late.height,
      samples: late.samples.map((s, i) => ({ ...s, D96: early.samples[i].D })) };
    const valid = late.samples.filter((s) => s.valid);
    log("pose", { name, valid: valid.length, ms: Date.now() - t0 });
    if (withSplit) {
      // Same pixels; the main pass above is the "all" channel.
      const result = { all: late.samples.map((x) => (x.valid ? x.D : null)) };
      for (const [mode, setting] of [["sun", { sky: 0 }], ["sky", { solar: false }]]) {
        await gv("setLighting", restore);
        await gv("setLighting", setting);
        await gv("settle", { frames: SETTLE });
        await gv("step", STEP);
        const r = await page.evaluate((list) => window.giRef.samples({ pixels: list }), pixels);
        result[mode] = r.samples.map((x) => (x.valid ? x.D : null));
        log("split", { pose: name, mode, ms: Date.now() - t0 });
      }
      await gv("setLighting", restore);
      split.poses[name] = result;
    }
  }
  await writeFile(resolve(cache, "engine.json"), JSON.stringify(out));
  if (withSplit) await writeFile(resolve(cache, "engine-split.json"), JSON.stringify(split));
  log("finished", { output: cache, ms: Date.now() - t0 });
  }
} catch (error) {
  log("error", { output, error: String(error?.stack ?? error) });
  process.exitCode = 2;
} finally {
  await lab?.close();
}
