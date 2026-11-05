// Explicit cold visual/lifecycle observations against the complete production hosts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const out = resolve(".local/validation/sssr-v4/inspection");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  extraArgs: ["--enable-unsafe-webgpu", "--enable-dawn-features=allow_unsafe_apis"]
});
const page = run.page;
const report = { browser: run.chromeVersion, steps: [], errors: [], complete: false };
page.on("pageerror", (error) => report.errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") report.errors.push(message.text());
});
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
const frames = async (count = 40) => {
  const first = await page.evaluate(() => window.rendererDevTools.status().frame);
  await page.waitForFunction(
    (target) => window.rendererDevTools.status().frame >= target || window.rendererDevTools.report().failure,
    first + count,
    { timeout: 120000, polling: 100 }
  );
  const failure = await page.evaluate(() => window.rendererDevTools.report().failure);
  assert.equal(failure, null);
};
const snapshot = async (name) => {
  await frames();
  const evidence = await page.evaluate(async () => {
    const renderer = window.rendererDevTools.inspectRenderer();
    await renderer.device.queue.onSubmittedWorkDone();
    const owner = renderer._defaultViewState.reflection;
    return {
      settings: renderer.screenSpaceReflectionsSettings,
      resolution: renderer.resolutionEvidence(),
      resources: renderer.graphics.resource_accounting.snapshot(),
      owner: owner
        ? {
            allocatedBytes: owner.allocatedBytes,
            reservedBytes: owner.reservedBytes,
            phase: owner.phase,
            capacity: owner.active.capacity,
            historyValid: !owner.invalid,
            retiredBytes: owner.retiredGpuBytes,
            textures: owner.active.textures.map((texture) => ({
              label: texture.label,
              width: texture.width,
              height: texture.height,
              format: texture.format,
              mipLevelCount: texture.mipLevelCount
            }))
          }
        : null,
      host: window.rendererDevTools.report()
    };
  });
  report.steps.push({ name, evidence });
  await page.screenshot({ path: resolve(out, name + ".png") });
  await save();
};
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
    { timeout: 180000, polling: 1000 }
  );
  assert.equal(await page.evaluate(() => window.rendererDevTools.report().asset.triangles), 86875);
  await snapshot("dungeon-default-low");
  await page.evaluate(() => window.rendererDevTools.setEffects({ reflectionResolution: "full-rate" }));
  await snapshot("dungeon-default-full");
  await page.evaluate(() => window.rendererDevTools.setEffects({ sssr: false }));
  await snapshot("dungeon-default-off");
  await page.evaluate(() =>
    window.rendererDevTools.setEffects({ sssr: true, reflectionResolution: "low-rate" })
  );
  await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
  await snapshot("dungeon-interior-low");
  await page.evaluate(() => window.rendererDevTools.setEffects({ reflectionResolution: "full-rate" }));
  await snapshot("dungeon-interior-full");
  await page.evaluate(() => window.rendererDevTools.setEffects({ reflectionResolution: "low-rate" }));
  await page.setViewportSize({ width: 1281, height: 721 });
  await snapshot("dungeon-odd-resize-low");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await snapshot("dungeon-resize-return-low");
  const baseBytes = report.steps.at(-1).evidence.owner.allocatedBytes;
  for (const rate of ["full-rate", "low-rate", "full-rate", "low-rate"]) {
    await page.evaluate(
      (reflectionResolution) => window.rendererDevTools.setEffects({ reflectionResolution }),
      rate
    );
    await frames(10);
  }
  await snapshot("dungeon-repeated-rate-return-low");
  assert.equal(report.steps.at(-1).evidence.owner.allocatedBytes, baseBytes);
  assert.equal(report.steps.at(-1).evidence.owner.retiredBytes, 0);
  await page.evaluate(async () => {
    await window.rendererDevTools.release();
  });
  report.dungeonReleased = true;
  await page.goto("http://localhost:5173/modules/sssr-kitchen/index.html?devtools=1", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => window.rendererDevTools?.report().ready || window.rendererDevTools?.report().failure,
    null,
    { timeout: 120000, polling: 200 }
  );
  await snapshot("kitchen-low");
  await page.evaluate(() => window.rendererDevTools.setEffects({ reflectionResolution: "full-rate" }));
  await snapshot("kitchen-full");
  await page.evaluate(() => window.rendererDevTools.setEffects({ sssr: false }));
  await snapshot("kitchen-off");
  await page.evaluate(() => {
    const renderer = window.rendererDevTools.inspectRenderer();
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, reflectionResolution: "low-rate" });
    renderer.render_debug_view = "screen-space-reflection-history-confidence";
  });
  await snapshot("kitchen-low-history");
  await page.evaluate(() => {
    const renderer = window.rendererDevTools.inspectRenderer();
    renderer.render_debug_view = "screen-space-reflection-raw";
  });
  await snapshot("kitchen-low-raw");
  await page.evaluate(async () => {
    await window.rendererDevTools.release();
  });
  assert.deepEqual(report.errors, []);
  report.complete = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  await save();
  await run.close();
  console.log(
    JSON.stringify({
      complete: report.complete,
      steps: report.steps.length,
      failure: report.failure,
      errors: report.errors
    })
  );
}
