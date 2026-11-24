// Frame-time capture and feature ablation of Sea Island per camera in real
// Chrome/WebGPU. Usage (from examples/): start the dev server, then
// `node modules/sea-island/perf.mjs`. Writes .local/showcase/sea-island/perf.json.
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(new URL("../../../validation/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const output = resolve(root, ".local/showcase/sea-island");
await mkdir(output, { recursive: true });
const base = process.env.EENGINE_EXAMPLES_URL ?? "http://127.0.0.1:5192";
const ALL_ON = { waterTransparent: true, sssr: true, clouds: true, vsm: true };
const VARIANTS = [
  ["baseline", {}],
  ["opaque water", { waterTransparent: false }],
  ["no SSSR", { sssr: false }],
  ["no clouds", { clouds: false }],
  ["no VSM", { vsm: false }],
  ["opaque water + no clouds", { waterTransparent: false, clouds: false }]
];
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
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${base}/modules/sea-island/index.html?devtools=0`);
  await page.waitForFunction(() => window.seaIslandDemo?.report().ready && window.seaIslandDemo.report().frame > 0, undefined, {
    timeout: 240000
  });
  await page.evaluate(() => window.seaIslandDemo.hideUI(true));
  const resolution = await page.evaluate(() => window.seaIslandDemo.report().resolution);
  console.log("resolution", JSON.stringify(resolution));
  for (const camera of ["meadow", "aerial", "coast"]) {
    for (const [name, change] of VARIANTS) {
      await page.evaluate(
        ([c, diag]) => {
          window.seaIslandDemo.setPreset("golden");
          window.seaIslandDemo.setCamera(c);
          window.seaIslandDemo.setDiagnostics(diag);
        },
        [camera, { ...ALL_ON, ...change }]
      );
      const start = await page.evaluate(() => window.seaIslandDemo.report().frame);
      await page.waitForFunction((f) => window.seaIslandDemo.report().frame >= f + 60, start, { timeout: 180000 });
      const r = await page.evaluate(async () => {
        const result = await window.seaIslandDemo.capturePerformance(60, "full");
        return { host: result.host, total: result.total, rows: result.rows };
      });
      const top = [...(r.rows ?? [])]
        .filter((row) => row.owner !== "Command span")
        .sort((a, b) => b.p50 - a.p50)
        .slice(0, 8)
        .map((row) => [row.owner, Number(row.p50.toFixed(2))]);
      results.push({ camera, variant: name, fps: r.host?.fps, gpuP50: r.total?.allCommand?.p50, top });
      console.log(
        camera.padEnd(7),
        name.padEnd(26),
        `fps ${r.host?.fps?.toFixed(1).padStart(5)}`,
        `gpu p50 ${r.total?.allCommand?.p50?.toFixed(2).padStart(6)} ms`,
        "|",
        top
          .slice(0, 4)
          .map(([owner, ms]) => `${owner} ${ms}`)
          .join(" · ")
      );
    }
  }
  await page.evaluate((all) => window.seaIslandDemo.setDiagnostics(all), ALL_ON);
} catch (error) {
  results.push({ failure: String(error?.stack ?? error) });
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "perf.json"), JSON.stringify({ results, errors }, null, 2));
  if (errors.length) console.error("page errors:", errors);
  await session.close?.();
  await session.browser?.close?.();
}
