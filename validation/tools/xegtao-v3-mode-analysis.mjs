// Serial same-host manual profile cost observations; no automatic production selection.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const out = resolve(process.env.EENGINE_AO_MODE_OUT ?? ".local/validation/xegtao-v3/manual-modes");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const page = run.page,
  report = { windows: [], errors: [], complete: false };
page.on("pageerror", (e) => report.errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") report.errors.push(m.text());
});
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
try {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(
    "http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1",
    { waitUntil: "domcontentloaded" }
  );
  await page.waitForFunction(
    () =>
      window.rendererDevTools?.report().load.fullQualityMs != null ||
      window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000 }
  );
  if (process.env.EENGINE_AO_RADIUS || process.env.EENGINE_AO_POWER) {
    await page.evaluate(
      ({ radius, power }) => {
        const renderer = window.rendererDevTools.inspectRenderer();
        renderer.setAmbientOcclusionSettings({
          ...renderer.ambientOcclusionSettings,
          ...(radius ? { radiusMeters: Number(radius) } : {}),
          ...(power ? { finalValuePower: Number(power) } : {})
        });
      },
      { radius: process.env.EENGINE_AO_RADIUS, power: process.env.EENGINE_AO_POWER }
    );
  }
  for (const view of ["default", "interior"]) {
    if (view === "interior")
      await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
    for (const [index, mode] of [
      "fast",
      "reference",
      "fast",
      "directional",
      "performance",
      "fast"
    ].entries()) {
      await page.evaluate((mode) => window.rendererDevTools.setEffects({ aoMode: mode }), mode);
      const start = await page.evaluate(() => window.rendererDevTools.status().frame);
      await page.waitForFunction((frame) => window.rendererDevTools.status().frame > frame + 90, start, {
        timeout: 120000
      });
      await page.evaluate(() =>
        window.rendererDevTools.beginCapture({ frames: 64, warmup: 30, timestampEveryAttempts: 1 })
      );
      await page.waitForFunction(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture.state),
        null,
        { timeout: 120000 }
      );
      const capture = await page.evaluate(() => window.rendererDevTools.capture());
      assert.equal(capture.capture.state, "finalized");
      const file = view + "-" + index + "-" + mode + ".json";
      await writeFile(resolve(out, file), JSON.stringify(capture, null, 2));
      await page.evaluate(() => window.rendererDevTools.releaseCapture());
      const begin = await page.evaluate(() => ({
        frame: window.rendererDevTools.status().frame,
        at: performance.now()
      }));
      await page.waitForTimeout(3000);
      const end = await page.evaluate(() => ({
        frame: window.rendererDevTools.status().frame,
        at: performance.now(),
        host: window.rendererDevTools.report(),
        memory: window.rendererDevTools.inspectRenderer().memoryEvidence()
      }));
      report.windows.push({
        view,
        mode,
        file,
        fps: (1000 * (end.frame - begin.frame)) / (end.at - begin.at),
        host: end.host,
        memory: end.memory
      });
      console.log(JSON.stringify({ view, mode, fps: report.windows.at(-1).fps }));
      await save();
    }
  }
  assert.deepEqual(report.errors, []);
  report.complete = true;
  await page.evaluate(() => window.rendererDevTools.release());
} catch (e) {
  report.failure = String(e.stack ?? e);
  process.exitCode = 1;
} finally {
  await save();
  await run.close();
}
