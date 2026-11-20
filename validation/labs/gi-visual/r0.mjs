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
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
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
const output = resolve(root, `.local/validation/gi-visual/${new Date().toISOString().replaceAll(":", "-")}-r0`);
await mkdir(output, { recursive: true });
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));
const result = { started: new Date().toISOString(), poses: {}, notes: [
  "Final frames are tone-mapped sRGB; linearised values are proportional to scene light only approximately, contributions are compared within one frame set.",
  "Shadow mask: base colour non-black and GI-on direct-only linear luminance below 2% of its 99th percentile."
] };

let server, chrome;
try {
  server = await createServer({
    configFile: resolve(root, "examples/integrated/sponza/vite.config.ts"),
    plugins: [{ name: "gi-visual-startup-gi", enforce: "pre", transform(code, id) {
      if (!id.split("?")[0].endsWith("/integrated/sponza/preset.ts")) return;
      const from = 'globalIlluminationSettings({ enabled: true, profile: "performance" })';
      if (!code.includes(from)) throw new Error("GI preset changed; update the R0 startup transform");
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
  let rect = null;
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const load = async (gi) => {
    await page.goto(`http://127.0.0.1:${port}/integrated/sponza/?performanceCapture=1${gi ? "" : "&gi=0"}`, { waitUntil: "domcontentloaded" });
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

  const images = {};
  const capture = async (gi) => {
    const base = await gv("lighting");
    for (const name of poseNames) {
      const pose = POSES[name];
      await gv("pose", pose.position, pose.target, true);
      await gv("settle", { frames: 96, needGi: gi });
      const set = (images[name] ??= {});
      for (const mode of MODES) {
        await gv("diagnostic", mode);
        await gv("step", 24);
        set[`${gi ? "on" : "off"}-${mode}`] = await shot(`${name}-gi-${gi ? "on" : "off"}-${mode}.png`);
      }
      await gv("diagnostic", "all");
      // (c) sky only, diffuse only
      await gv("setLighting", { solar: false });
      await gv("diagnostic", "diffuse-only");
      await gv("settle", { frames: 120, needGi: gi });
      set[`${gi ? "on" : "off"}-sky-diffuse`] = await shot(`${name}-gi-${gi ? "on" : "off"}-sky-diffuse.png`);
      await gv("diagnostic", "all");
      await gv("setLighting", { solar: base.solarEnabled });
      if (gi) {
        // (b) sun only voxel audit
        await gv("setLighting", { sky: 0 });
        await gv("settle", { frames: 160 });
        const entry = (result.poses[name] ??= {});
        entry.voxelAudit = await gv("sunAudit", { samples: 3000 });
        entry.voxelAuditNoVsm = null;
        await gv("setGiShadow", false);
        await gv("settle", { frames: 160 });
        entry.voxelAuditNoVsm = await gv("sunAudit", { samples: 3000 });
        await gv("setGiShadow", true);
        await gv("setLighting", { sky: base.skyLuminanceScale });
        await gv("settle", { frames: 64 });
        await gv("debugView", "base-color");
        await gv("step", 90);
        set.albedo = await shot(`${name}-albedo.png`);
        await gv("debugView", "none");
        await gv("step", 90);
        log("audit", { pose: name, confusion: entry.voxelAudit.confusion, perCosine: entry.voxelAudit.perCosine, noVsm: entry.voxelAuditNoVsm.perCosine });
      }
    }
  };
  await load(true);
  await capture(true);
  await load(false);
  await capture(false);

  // ------------------------------------------------------------ analysis
  const lum = (img, k) => 0.2126 * LINEAR[img.rgb[k * 3]] + 0.7152 * LINEAR[img.rgb[k * 3 + 1]] + 0.0722 * LINEAR[img.rgb[k * 3 + 2]];
  for (const name of poseNames) {
    const set = images[name];
    const n = set.albedo.width * set.albedo.height;
    const direct = Float64Array.from({ length: n }, (_, k) => lum(set["on-direct-only"], k));
    const sorted = Float64Array.from(direct).sort();
    const cut = 0.02 * sorted[Math.floor(n * 0.99)];
    const mask = new Uint8Array(n);
    let count = 0;
    for (let k = 0; k < n; k++) {
      if (lum(set.albedo, k) < 0.03 || direct[k] > cut) continue;
      mask[k] = 1;
      count++;
    }
    const albedoSum = [0, 0, 0];
    for (let k = 0; k < n; k++) if (mask[k]) for (let c = 0; c < 3; c++) albedoSum[c] += LINEAR[set.albedo.rgb[k * 3 + c]];
    const light = (img) => {
      const sum = [0, 0, 0];
      for (let k = 0; k < n; k++) if (mask[k]) for (let c = 0; c < 3; c++) sum[c] += LINEAR[img.rgb[k * 3 + c]];
      const l = sum.map((v, c) => v / Math.max(1e-9, albedoSum[c]));
      return { rgb: l.map((v) => +v.toFixed(4)), luminance: +(0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]).toFixed(4), redOverBlue: +(l[0] / Math.max(1e-9, l[2])).toFixed(3) };
    };
    const split = {};
    for (const gi of ["on", "off"]) {
      split[gi] = {};
      for (const mode of MODES) split[gi][mode] = light(set[`${gi}-${mode}`]);
      const all = split[gi].all.luminance;
      split[gi].specularShare = +(split[gi]["specular-only"].luminance / Math.max(1e-9, all)).toFixed(3);
      split[gi].diffuseShare = +(split[gi]["diffuse-only"].luminance / Math.max(1e-9, all)).toFixed(3);
    }
    // (c) sky-only diffuse ratio GI on / off per pixel (albedo non-black, both lit)
    const ratios = [];
    for (let k = 0; k < n; k += 3) {
      if (lum(set.albedo, k) < 0.03) continue;
      const off = lum(set["off-sky-diffuse"], k), on = lum(set["on-sky-diffuse"], k);
      if (off < 1e-4) continue;
      ratios.push(on / off);
    }
    ratios.sort((a, b) => a - b);
    const q = (p) => +(ratios[Math.floor(p * (ratios.length - 1))] ?? NaN).toFixed(3);
    const entry = (result.poses[name] ??= {});
    entry.shadowPixels = +(count / n).toFixed(4);
    entry.shadowLight = split;
    entry.skyDiffuseRatio = { pixels: ratios.length, p10: q(0.1), p50: q(0.5), p90: q(0.9), p99: q(0.99) };
    log("analysis", { pose: name, shadowPixels: entry.shadowPixels, on: split.on, off: split.off, skyRatio: entry.skyDiffuseRatio });
  }
  result.ended = new Date().toISOString();
  await writeFile(resolve(output, "r0.json"), JSON.stringify(result, null, 2));
  log("finished", { output });
} catch (error) {
  result.error = String(error?.stack ?? error);
  await writeFile(resolve(output, "r0.json"), JSON.stringify(result, null, 2));
  log("error", { output, error: String(error?.message ?? error) });
  process.exitCode = 2;
} finally {
  await chrome?.close?.();
  await server?.close();
}
