// W6 sky-check (gate, ~2 min): sky visibility of the GI chain against the
// rasterised mesh. Replaces the 'GI on / GI off' shadow comparison, whose
// reference (unoccluded IBL) assumes sky visibility 1.
// Origin note — derived from the R0 root-cause checks for the GI "grey-blue shadow" and darkness on Sponza.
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
const output = resolve(root, `.local/validation/gi-visual/${new Date().toISOString().replaceAll(":", "-")}-sky-check`);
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

  await load(true);
  const url = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/sky-audit.mjs`;
  await page.evaluate(async (u) => { window.giSkyAudit = (await import(u)).installSkyAudit(); }, url);
  const out = { checks: [] };
  const check = (name, value, limit, pass, note = "") => { out.checks.push({ name, value, limit, pass, note }); log("check", { name, value, limit, pass }); };
  // 1. Voxel world vs mesh: cosine-weighted sky visibility at fixed atrium points.
  const points = { "atrium-floor": [0, 0.3, 0], "atrium-mid": [0, 5, 0] };
  const views = [[0.017, 1, 0], [0.766, 0.643, 0], [0, 0.643, 0.766], [-0.766, 0.643, 0], [0, 0.643, -0.766]];
  const N = 24;
  for (const [name, p] of Object.entries(points)) {
    const bins = new Map();
    for (const v of views) {
      await gv("pose", p, p.map((c, i) => c + v[i]), true);
      await gv("settle", { frames: 48 });
      const r = await page.evaluate(() => window.giSkyAudit.meshCompare({ stride: 32 }));
      for (const [dx, dy, dz, meshSky, voxelSky] of r.rays) {
        if (dy <= 0) continue;
        const key = Math.floor((dx + 1) / 2 * N) + N * Math.floor((dz + 1) / 2 * N);
        const b = bins.get(key) ?? { n: 0, mesh: 0, voxel: 0 };
        b.n++; b.mesh += meshSky; b.voxel += voxelSky;
        bins.set(key, b);
      }
    }
    let covered = 0, mesh = 0, voxel = 0;
    for (const b of bins.values()) { covered++; mesh += b.mesh / b.n; voxel += b.voxel / b.n; }
    const meshV = mesh / covered, voxelV = voxel / covered;
    out[name] = { meshV, voxelV };
    // Baseline after W6: 0.74 floor / 0.87 mid (thin geometry over-occludes, R5).
    check(`${name}: voxel / mesh sky visibility`, voxelV / meshV, ">= 0.7", voxelV / meshV >= 0.7,
      `mesh ${meshV.toFixed(4)}, voxel ${voxelV.toFixed(4)}; R5 target 0.9`);
  }
  // 2. Probe chain vs voxel world: GPU probe rays reaching the sky against a CPU
  //    march from the same probes through the same store.
  const pose = { position: [-8, 7, 0.4], target: [4, 0, 0.4] };
  await gv("pose", pose.position, pose.target, true);
  await gv("settle", { frames: 96 });
  await gv("step", 1);
  // 40 probes x 36 rays gave ~40 sky rays (sky fraction ~3%): +-40% between two
  // runs of identical code. 300 probes keep the ratio within ~+-12%.
  const probe = await page.evaluate(() => window.giSkyAudit.probeAudit({ maxProbes: 300, dirs: 48 }));
  out.probe = probe;
  const ratio = probe.gpuSkyFraction / Math.max(1e-6, probe.cpuVoxelSkyLifted);
  check("probe rays reaching sky / CPU voxel march", ratio, "0.8 – 1.25", ratio >= 0.8 && ratio <= 1.25,
    `GPU ${probe.gpuSkyFraction.toFixed(4)}, CPU ${probe.cpuVoxelSkyLifted.toFixed(4)}, accumulated V ${probe.accumulatedVMean.toFixed(4)}`);
  out.passed = out.checks.every((c) => c.pass);
  await writeFile(resolve(output, "sky-check.json"), JSON.stringify(out, null, 2));
  log("finished", { output, passed: out.passed });
  process.exitCode = out.passed ? 0 : 1;
} catch (error) {
  log("error", { output, error: String(error?.stack ?? error) });
  process.exitCode = 2;
} finally {
  await chrome?.close?.();
  await server?.close();
}
