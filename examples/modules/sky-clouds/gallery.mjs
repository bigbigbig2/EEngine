// Render every look in looks.mjs from one page load (sky + template view)
// and record FPS. Usage (from examples/, dev server on 5173):
//   node modules/sky-clouds/gallery.mjs --round r1
//   node modules/sky-clouds/gallery.mjs --round r2 --only puffy,backlit
// Writes .local/showcase/sky-clouds/gallery/<round>/NN-<id>-<camera>.png + gallery.json
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const { values: args } = parseArgs({
  options: {
    round: { type: "string", default: "r1" },
    looks: { type: "string", default: "looks.mjs" },
    only: { type: "string" },
    camera: { type: "string", default: "sky,template" },
    settle: { type: "string", default: "120" },
    width: { type: "string", default: "1600" },
    height: { type: "string", default: "900" },
    panel: { type: "boolean", default: false }
  }
});
const here = fileURLToPath(new URL(".", import.meta.url));
const { LOOKS } = await import(pathToFileURL(resolve(here, args.looks)).href);
const selected = args.only ? LOOKS.filter((l) => args.only.split(",").includes(l.id)) : LOOKS;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(new URL("../../../validation/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const output = resolve(root, ".local/showcase/sky-clouds/gallery", args.round);
await mkdir(output, { recursive: true });
const base = process.env.EENGINE_EXAMPLES_URL ?? "http://127.0.0.1:5173";
const session = await launchChrome({
  chromium,
  executablePath: process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const page = await session.context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const results = [];
try {
  await page.setViewportSize({ width: Number(args.width), height: Number(args.height) });
  await page.goto(`${base}/modules/sky-clouds/index.html?devtools=0`);
  await page.waitForFunction(() => document.querySelector("#loading.complete") && window.skyCloudsDemo, undefined, {
    timeout: 240000
  });
  await page.evaluate((show) => window.skyCloudsDemo.hidePanel(!show), args.panel);
  for (const [index, entry] of selected.entries()) {
    const number = String(LOOKS.indexOf(entry) + 1).padStart(2, "0");
    await page.evaluate((look) => window.skyCloudsDemo.applyLook(look), entry.look);
    const row = { number, id: entry.id, name: entry.name, look: entry.look, views: {} };
    for (const camera of args.camera.split(",")) {
      const fps = await page.evaluate(
        async ({ camera, settle }) => {
          const d = window.skyCloudsDemo;
          d.setCameraView(camera);
          d.renderer().invalidateTemporalHistory();
          const r = d.renderer();
          const frame = () => new Promise((s) => requestAnimationFrame(() => s()));
          const target = r.frame_count + settle;
          while (r.frame_count < target) await frame();
          const f0 = r.frame_count,
            t0 = performance.now();
          while (r.frame_count < f0 + 60) await frame();
          return (60 * 1000) / (performance.now() - t0);
        },
        { camera, settle: Number(args.settle) }
      );
      const file = resolve(output, `${number}-${entry.id}-${camera}.png`);
      await page.screenshot({ path: file });
      // FPS is vsync-capped; GPU timestamps give the real cost.
      const gpu = await page.evaluate(async () => {
        const g = await window.skyCloudsDemo.gpuCapture(60);
        const rows = g?.rows ?? [];
        const cloud = rows
          .filter((r) => /^Cloud\//.test(r.owner) || /EnvironmentResolve/.test(r.owner))
          .reduce((s, r) => s + (r.mean ?? 0), 0);
        return { cloudMs: cloud, totalMs: g?.total?.allCommand?.mean ?? null };
      });
      row.views[camera] = {
        file,
        fps: Number(fps.toFixed(1)),
        cloudMs: Number(gpu.cloudMs.toFixed(2)),
        totalMs: gpu.totalMs === null ? null : Number(gpu.totalMs.toFixed(2))
      };
    }
    results.push(row);
    console.log(
      `${number} ${entry.name.padEnd(8, "　")} ` +
        Object.entries(row.views)
          .map(([c, v]) => `${c} ${v.fps} FPS 云 ${v.cloudMs} ms 整帧 ${v.totalMs} ms`)
          .join(" · ")
    );
    void index;
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "gallery.json"), JSON.stringify({ results, errors }, null, 2));
  if (errors.length) console.error("page errors:", errors);
  await session.close?.();
  await session.browser?.close?.();
}
