// Headless screenshots of Sky & Clouds for look comparisons.
// Usage (from examples/, dev server on 5173):
//   node modules/sky-clouds/capture.mjs --label soft --camera sky
//   node modules/sky-clouds/capture.mjs --label test --weather '{"coverage":0.4}' --sun 215,25
// Writes .local/showcase/sky-clouds/capture/<label>-<camera>.png and prints FPS.
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const { values: args } = parseArgs({
  options: {
    label: { type: "string", default: "current" },
    camera: { type: "string", default: "sky,template" },
    preset: { type: "string", default: "day" },
    weather: { type: "string" },
    layers: { type: "string" },
    sun: { type: "string" },
    exposure: { type: "string" },
    settle: { type: "string", default: "150" }
  }
});
const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(new URL("../../../validation/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const output = resolve(root, ".local/showcase/sky-clouds/capture");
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
try {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`${base}/modules/sky-clouds/index.html?devtools=0&preset=${args.preset}`);
  await page.waitForFunction(() => document.querySelector("#loading.complete") && window.skyCloudsDemo, undefined, {
    timeout: 240000
  });
  await page.evaluate(
    ({ weather, layers, sun, exposure }) => {
      const d = window.skyCloudsDemo;
      d.hidePanel(true);
      const env = d.environment();
      if (weather) env.weather.configure(JSON.parse(weather));
      if (layers) {
        const patch = JSON.parse(layers);
        env.weather.configure({
          layers: env.weather.snapshot().layers.map((l, i) => ({ ...l, ...(patch[i] ?? {}) }))
        });
      }
      if (sun) {
        const [az, el] = sun.split(",").map(Number);
        const a = (az * Math.PI) / 180,
          e = (el * Math.PI) / 180;
        env.setSun([Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)], env.snapshot().sunIrradiance);
      }
      if (exposure) d.renderer().setFixedExposure(Number(exposure));
    },
    { weather: args.weather, layers: args.layers, sun: args.sun, exposure: args.exposure }
  );
  for (const camera of args.camera.split(",")) {
    await page.evaluate((c) => {
      window.skyCloudsDemo.setCameraView(c);
      window.skyCloudsDemo.renderer().invalidateTemporalHistory();
    }, camera);
    const fps = await page.evaluate(async (frames) => {
      const r = window.skyCloudsDemo.renderer();
      const target = r.frame_count + Number(frames);
      while (r.frame_count < target) await new Promise((s) => requestAnimationFrame(() => s()));
      const f0 = r.frame_count,
        t0 = performance.now();
      while (r.frame_count < f0 + 60) await new Promise((s) => requestAnimationFrame(() => s()));
      return (60 * 1000) / (performance.now() - t0);
    }, args.settle);
    const file = resolve(output, `${args.label}-${camera}.png`);
    await page.screenshot({ path: file });
    console.log(`${camera}: ${fps.toFixed(1)} FPS → ${file}`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (errors.length) console.error("page errors:", errors);
  await session.close?.();
  await session.browser?.close?.();
}
