// Screenshot every preset × camera of Sea Island in real Chrome/WebGPU.
// Usage (from examples/): start `npm run demo:sea-island` first, then
//   node modules/sea-island/capture.mjs
// Env: EENGINE_CHROME_PATH, EENGINE_EXAMPLES_URL (default http://127.0.0.1:5192)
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
const session = await launchChrome({
  chromium,
  executablePath: process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const shots = [
  ["golden", "meadow"],
  ["golden", "aerial"],
  ["sunset", "coast"],
  ["sunset", "meadow"],
  ["night", "coast"]
];
const results = [];
const page = await session.context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
try {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${base}/modules/sea-island/index.html?devtools=0`);
  await page.waitForFunction(() => window.seaIslandDemo?.report().ready && window.seaIslandDemo.report().frame > 0, undefined, {
    timeout: 240000
  });
  await page.evaluate(() => window.seaIslandDemo.hideUI(true));
  for (const [preset, camera] of shots) {
    await page.evaluate(
      ([p, c]) => {
        window.seaIslandDemo.setPreset(p);
        window.seaIslandDemo.setCamera(c);
      },
      [preset, camera]
    );
    // Let temporal history, clouds and VSM settle.
    const start = await page.evaluate(() => window.seaIslandDemo.report().frame);
    await page.waitForFunction((f) => window.seaIslandDemo.report().frame >= f + 90, start, { timeout: 120000 });
    const file = resolve(output, `${preset}-${camera}.png`);
    await page.screenshot({ path: file });
    const report = await page.evaluate(() => window.seaIslandDemo.report());
    results.push({ preset, camera, file, frame: report.frame, failed: report.failed });
    console.log("captured", file);
  }
} catch (error) {
  await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
  results.push({ failure: String(error?.stack ?? error) });
  console.error(error);
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "capture.json"), JSON.stringify({ results, errors }, null, 2));
  if (errors.length) console.error("page errors:", errors);
  await session.close?.();
  await session.browser?.close?.();
}
